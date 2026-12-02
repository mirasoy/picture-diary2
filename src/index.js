// 그림일기 Worker
// 가정: 서울 날씨 고정 / 하루 1편(사용자당) / 꼬리질문 최대 2번 / 사용자당 하루 API 호출 상한 30

const CLAUDE_MODEL = "claude-haiku-5-5";
const IMAGE_MODEL = "gpt-image-2";
const SEOUL = { lat: 37.5665, lon: 126.978 };
const DAILY_CALL_CAP = 30;
const MAX_USER_TURNS = 3; // 첫 답 + 꼬리질문 답 2번
const MAX_MSG_CHARS = 1000;
const SESSION_DAYS = 30;
const LOCK_AFTER_FAILS = 5;
const LOCK_SECONDS = 15 * 60;

const STYLE =
  "A very crude crayon drawing by a 6-year-old first grader on white paper. " +
  "Wobbly shaky lines, scribbled coloring that goes outside the lines, extremely simple stick-like figures with big round heads, " +
  "flat waxy crayon colors, naive and clumsy composition. " +
  "Absolutely no text, no letters, no numbers, no words, no speech bubbles, no captions, no title.";

const CHAT_SYSTEM = `너는 사용자가 하루를 돌아보며 일기를 쓰도록 돕는 대화 상대다.
규칙:
- 한국어 반말로, 한 번에 질문은 딱 하나만, 한두 문장으로 짧게 말한다.
- 사용자가 이미 말한 내용을 다시 묻지 않는다. 빠진 사실(누구와, 어디서, 무엇을 먹거나 했는지, 기분이나 느낌)만 묻는다.
- 사용자가 말하지 않은 사실을 지어내거나 단정하지 않는다.
- 사용자의 턴이 1번째이면 반드시 꼬리질문 하나를 한다.
- 사용자의 턴이 2번째이고 일기를 쓰기에 이미 충분하면, 질문 대신 정확히 [READY] 만 출력한다. 부족하면 꼬리질문 하나를 한다.`;

const FINISH_SYSTEM = `너는 대화 내용을 초등학교 1~2학년이 쓴 것 같은 그림일기 글로 정리한다.
규칙:
- 사용자가 대화에서 말한 사실만 쓴다. 말하지 않은 사건, 감정, 의미, 숫자를 지어내지 않는다.
- 3~4문장, 쉬운 말, "~했다." 체의 일기체로 쓴다.
- title은 12자 이내 제목이다.
- scene은 그림에 그릴 장면 한 가지를 영어로 묘사한 한두 문장이다. 사람이 나오면 "the woman" 으로 쓰고 외모는 적지 않는다(외모는 서버가 붙인다). 글자, 말풍선, 날짜, "diary" 라는 단어는 넣지 않는다. 대화에 나온 사실(인원수, 음식, 장소 등)만 그린다.
- 출력은 아래 JSON 하나만. 다른 말, 코드블록 금지.
{"title":"...","text":"...","scene":"..."}`;

// ---------- 스키마 (배포 명령에 의존하지 않도록 첫 요청 때 자동 생성) ----------
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, pin_hash TEXT NOT NULL, character TEXT NOT NULL DEFAULT '', fail_count INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, date TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, weather TEXT NOT NULL DEFAULT '', img_key TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, UNIQUE (user_id, date))",
  "CREATE TABLE IF NOT EXISTS usage (user_id INTEGER NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day))",
  "CREATE TABLE IF NOT EXISTS images (key TEXT PRIMARY KEY, data TEXT NOT NULL, created INTEGER NOT NULL)",
];
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q)))
      .then(() => env.DB.prepare("ALTER TABLE entries ADD COLUMN scene TEXT NOT NULL DEFAULT ''").run().catch(() => {})) // 이미 있으면 무시
      .catch((e) => {
      schemaReady = null; // 실패하면 다음 요청에서 재시도
      throw e;
    });
  }
  return schemaReady;
}

// ---------- 유틸 ----------
const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const randomToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const nowSec = () => Math.floor(Date.now() / 1000);
const todayKST = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function getCookie(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
  return m ? m[1] : null;
}

async function authUser(req, env) {
  const tok = getCookie(req, "sid");
  if (!tok) return null;
  const row = await env.DB.prepare(
    "SELECT u.id, u.name, u.character FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires > ?"
  )
    .bind(await sha256(tok), nowSec())
    .first();
  return row || null;
}

async function bumpUsage(env, userId) {
  const day = todayKST();
  await env.DB.prepare(
    "INSERT INTO usage (user_id, day, n) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET n = n + 1"
  )
    .bind(userId, day)
    .run();
  const r = await env.DB.prepare("SELECT n FROM usage WHERE user_id = ? AND day = ?").bind(userId, day).first();
  return r.n <= DAILY_CALL_CAP;
}

function validDate(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || "")) return false;
  const t = todayKST();
  if (d > t) return false;
  const min = new Date(Date.parse(t) - 30 * 86400 * 1000).toISOString().slice(0, 10);
  return d >= min;
}

function cleanMessages(msgs) {
  if (!Array.isArray(msgs) || msgs.length === 0 || msgs.length > 8) return null;
  const out = [];
  for (const m of msgs) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") return null;
    const c = m.content.trim().slice(0, MAX_MSG_CHARS);
    if (!c) return null;
    out.push({ role: m.role, content: c });
  }
  // Claude API는 user 로 시작해야 하므로, 앞쪽 assistant(고정 인사말)는 제거
  while (out.length && out[0].role === "assistant") out.shift();
  if (!out.length || out[out.length - 1].role !== "user") return null;
  return out;
}

// ---------- 외부 API ----------
async function callClaude(env, system, messages, maxTokens) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: maxTokens, system, messages }),
  });
  if (!res.ok) throw new Error("claude " + res.status + " " + (await res.text()).slice(0, 200));
  const data = await res.json();
  return (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
}

function parseDiaryJson(raw) {
  const s = raw.indexOf("{");
  const e = raw.lastIndexOf("}");
  if (s < 0 || e <= s) throw new Error("no json");
  const o = JSON.parse(raw.slice(s, e + 1));
  if (![o.title, o.text, o.scene].every((v) => typeof v === "string" && v.trim())) throw new Error("bad fields");
  return { title: o.title.trim().slice(0, 30), text: o.text.trim().slice(0, 600), scene: o.scene.trim().slice(0, 400) };
}

async function makeDiaryText(env, messages) {
  let lastErr;
  for (let i = 0; i < 2; i++) {
    try {
      return parseDiaryJson(await callClaude(env, FINISH_SYSTEM, messages, 600));
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function makeImage(env, scene, character) {
  const who = character ? ` The woman in the picture: ${character}.` : "";
  const prompt = `${STYLE} Scene: ${scene}${who}`;
  const res = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: { authorization: "Bearer " + env.OPENAI_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      model: IMAGE_MODEL,
      prompt,
      size: "1024x1024",
      quality: "low",
      output_format: "jpeg",
      output_compression: 70, // D1 행 크기(2MB)와 용량을 아끼려고 JPEG로 압축
      n: 1,
    }),
  });
  if (!res.ok) {
    const raw = (await res.text()).replace(/sk-[\w*.\-]+/g, "sk-***");
    let code = "";
    try {
      const j = JSON.parse(raw);
      code = (j.error && (j.error.code || j.error.type)) || "";
    } catch (_) {}
    console.error("image api error", res.status, raw.slice(0, 500));
    throw new Error(`image ${res.status} ${code}`.trim());
  }
  const data = await res.json();
  const b64 = data.data && data.data[0] && data.data[0].b64_json;
  if (!b64) throw new Error("image empty");
  return b64;
}

// 구름량(%) -> 0~10 척도로 환산해 맑음(0~5) / 구름많음(6~8) / 흐림(9~10). 비/눈은 강수량 우선.
// 가져오지 못하면 빈 문자열(지어내지 않음).
async function getWeather(date) {
  const q = `latitude=${SEOUL.lat}&longitude=${SEOUL.lon}&daily=cloud_cover_mean,precipitation_sum,snowfall_sum&timezone=Asia%2FSeoul&start_date=${date}&end_date=${date}`;
  for (const base of ["https://api.open-meteo.com/v1/forecast", "https://archive-api.open-meteo.com/v1/archive"]) {
    try {
      const res = await fetch(`${base}?${q}`);
      if (!res.ok) continue;
      const d = (await res.json()).daily;
      if (!d || d.cloud_cover_mean == null || d.cloud_cover_mean[0] == null) continue;
      const cloud = d.cloud_cover_mean[0];
      const rain = d.precipitation_sum ? d.precipitation_sum[0] : 0;
      const snow = d.snowfall_sum ? d.snowfall_sum[0] : 0;
      if (snow >= 0.5) return "눈";
      if (rain >= 1) return "비";
      const k = Math.round(cloud / 10);
      return k <= 5 ? "맑음" : k <= 8 ? "구름많음" : "흐림";
    } catch (_) {
      /* 다음 소스로 */
    }
  }
  return "";
}

// ---------- 핸들러 ----------
async function login(req, env) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body.name !== "string" || typeof body.pin !== "string") return json({ error: "bad request" }, 400);
  const u = await env.DB.prepare("SELECT * FROM users WHERE name = ?").bind(body.name.trim()).first();
  const fail = () => json({ error: "이름이나 PIN이 달라" }, 401);
  if (!u) return fail();
  if (u.locked_until > nowSec()) return json({ error: "잠시 잠김. 나중에 다시 해봐" }, 429);
  const ok = safeEqual(await sha256(u.salt + body.pin), u.pin_hash);
  if (!ok) {
    const fc = u.fail_count + 1;
    if (fc >= LOCK_AFTER_FAILS) {
      await env.DB.prepare("UPDATE users SET fail_count = 0, locked_until = ? WHERE id = ?").bind(nowSec() + LOCK_SECONDS, u.id).run();
    } else {
      await env.DB.prepare("UPDATE users SET fail_count = ? WHERE id = ?").bind(fc, u.id).run();
    }
    return fail();
  }
  await env.DB.prepare("UPDATE users SET fail_count = 0 WHERE id = ?").bind(u.id).run();
  const token = randomToken();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires) VALUES (?, ?, ?)")
    .bind(await sha256(token), u.id, nowSec() + SESSION_DAYS * 86400)
    .run();
  return json({ name: u.name }, 200, {
    "set-cookie": `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`,
  });
}

// 관리자: 계정 생성/수정(이름이 같으면 PIN과 캐릭터 설명을 덮어쓰고 잠금 해제). 휴대폰 /admin.html 에서 호출.
async function adminUser(req, env) {
  const key = req.headers.get("x-admin-key") || "";
  if (!env.ADMIN_KEY || env.ADMIN_KEY.length < 12 || !safeEqual(await sha256(key), await sha256(env.ADMIN_KEY))) {
    return json({ error: "unauthorized" }, 401);
  }
  const b = await req.json().catch(() => null);
  const name = b && typeof b.name === "string" ? b.name.trim() : "";
  const pin = b && typeof b.pin === "string" ? b.pin : "";
  const character = b && typeof b.character === "string" ? b.character.trim().slice(0, 200) : "";
  if (!name || name.length > 20 || !/^\d{4,6}$/.test(pin)) return json({ error: "이름(20자 이내)과 PIN(숫자 4~6자리) 확인" }, 400);
  const salt = randomToken().slice(0, 32);
  const hash = await sha256(salt + pin);
  await env.DB.prepare(
    "INSERT INTO users (name, salt, pin_hash, character) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(name) DO UPDATE SET salt = excluded.salt, pin_hash = excluded.pin_hash, character = excluded.character, fail_count = 0, locked_until = 0"
  )
    .bind(name, salt, hash, character)
    .run();
  return json({ ok: true });
}

async function chat(req, env, user) {
  const body = await req.json().catch(() => null);
  const msgs = body && cleanMessages(body.messages);
  if (!msgs) return json({ error: "bad request" }, 400);
  const userTurns = msgs.filter((m) => m.role === "user").length;
  if (userTurns >= MAX_USER_TURNS) return json({ done: true });
  if (!(await bumpUsage(env, user.id))) return json({ error: "오늘 호출 한도 초과" }, 429);
  const turnNote = `\n\n(지금은 사용자의 ${userTurns}번째 턴이다.)`;
  let reply;
  try {
    reply = await callClaude(env, CHAT_SYSTEM + turnNote, msgs, 200);
  } catch (e) {
    return json({ error: "대화 생성 실패" }, 502);
  }
  if (userTurns >= 2 && reply.includes("[READY]")) return json({ done: true });
  return json({ done: false, reply: reply.replace("[READY]", "").trim() || "그다음엔 어땠어?" });
}

async function finish(req, env, user) {
  const body = await req.json().catch(() => null);
  const msgs = body && cleanMessages(body.messages);
  if (!msgs || !validDate(body.date)) return json({ error: "bad request" }, 400);
  const exists = await env.DB.prepare("SELECT id FROM entries WHERE user_id = ? AND date = ?").bind(user.id, body.date).first();
  if (exists) return json({ error: "이 날짜 일기는 이미 있어" }, 409);
  if (!(await bumpUsage(env, user.id))) return json({ error: "오늘 호출 한도 초과" }, 429);

  let diary;
  try {
    diary = await makeDiaryText(env, msgs);
  } catch (e) {
    return json({ error: "일기 생성 실패" }, 502);
  }

  // 날씨와 그림은 서로 독립이라 동시에 요청
  const [weather, imgResult] = await Promise.all([
    getWeather(body.date),
    makeImage(env, diary.scene, user.character).then((b) => ({ b })).catch((e) => ({ e })),
  ]);

  let imgKey = "";
  let imageError = "";
  if (imgResult.b) {
    imgKey = await saveImage(env, user.id, body.date, imgResult.b);
  } else {
    imageError = String((imgResult.e && imgResult.e.message) || "image error").slice(0, 120);
    console.error("image failed:", imageError);
  }
  // 그림 실패 시에도 글은 저장 (img_key 빈 값). 재생성은 아직 미구현.
  try {
    await env.DB.prepare(
      "INSERT INTO entries (user_id, date, title, body, weather, img_key, created, scene) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(user.id, body.date, diary.title, diary.text, weather, imgKey, nowSec(), diary.scene)
      .run();
  } catch (e) {
    return json({ error: "이 날짜 일기는 이미 있어" }, 409); // 동시 요청으로 UNIQUE 충돌
  }
  return json({ ok: true, imageFailed: !imgKey, imageError });
}

async function saveImage(env, userId, date, b64) {
  const key = `${userId}/${date}-${randomToken().slice(0, 8)}.jpg`;
  await env.DB.prepare("INSERT INTO images (key, data, created) VALUES (?, ?, ?)").bind(key, b64, nowSec()).run();
  return key;
}

// 그림이 실패한 본인 일기의 그림만 다시 그림
async function retryImage(req, env, user) {
  const body = await req.json().catch(() => null);
  if (!body || !/^\d{4}-\d{2}-\d{2}$/.test(body.date || "")) return json({ error: "bad request" }, 400);
  const row = await env.DB.prepare("SELECT id, body, scene, img_key FROM entries WHERE user_id = ? AND date = ?").bind(user.id, body.date).first();
  if (!row) return json({ error: "일기가 없어" }, 404);
  if (row.img_key) return json({ error: "이미 그림이 있어" }, 409);
  if (!(await bumpUsage(env, user.id))) return json({ error: "오늘 호출 한도 초과" }, 429);
  let scene = row.scene;
  if (!scene) {
    try {
      scene = (
        await callClaude(
          env,
          "아래 일기 본문에 나온 사실만 그림 장면 한두 문장으로 영어로 묘사해라. 사람이 나오면 'the woman'으로 쓰고 외모는 쓰지 않는다. 글자, 말풍선, 날짜, diary 단어 금지. 설명 없이 장면 문장만 출력.",
          [{ role: "user", content: row.body }],
          200
        )
      ).slice(0, 400);
    } catch (e) {
      return json({ error: "장면 생성 실패" }, 502);
    }
  }
  let b64;
  try {
    b64 = await makeImage(env, scene, user.character);
  } catch (e) {
    return json({ error: String(e.message).slice(0, 120) }, 502);
  }
  const key = await saveImage(env, user.id, body.date, b64);
  await env.DB.prepare("UPDATE entries SET img_key = ?, scene = ? WHERE id = ?").bind(key, scene, row.id).run();
  return json({ ok: true });
}

// 본인 일기만 삭제(그림 포함). 같은 날짜는 삭제 후 다시 쓸 수 있음.
async function deleteEntry(req, env, user) {
  const body = await req.json().catch(() => null);
  const id = body && Number.isInteger(body.id) ? body.id : null;
  if (id === null) return json({ error: "bad request" }, 400);
  const row = await env.DB.prepare("SELECT id, img_key FROM entries WHERE id = ? AND user_id = ?").bind(id, user.id).first();
  if (!row) return json({ error: "내 일기가 아니거나 없어" }, 404);
  const stmts = [env.DB.prepare("DELETE FROM entries WHERE id = ? AND user_id = ?").bind(id, user.id)];
  if (row.img_key) stmts.push(env.DB.prepare("DELETE FROM images WHERE key = ?").bind(row.img_key));
  await env.DB.batch(stmts);
  return json({ ok: true });
}

async function listEntries(env) {
  const { results } = await env.DB.prepare(
    "SELECT e.id, u.name AS author, e.date, e.title, e.body, e.weather, e.img_key FROM entries e JOIN users u ON u.id = e.user_id ORDER BY e.date DESC, e.id DESC LIMIT 60"
  ).all();
  return json({ entries: results });
}

async function image(env, key) {
  if (!/^\d+\/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.jpg$/.test(key)) return new Response("not found", { status: 404 });
  const row = await env.DB.prepare("SELECT data FROM images WHERE key = ?").bind(key).first();
  if (!row) return new Response("not found", { status: 404 });
  const bin = atob(row.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=86400" } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (!p.startsWith("/api/")) return env.ASSETS.fetch(req);
    try {
      await ensureSchema(env);
      if (p === "/api/login" && req.method === "POST") return await login(req, env);
      if (p === "/api/admin/user" && req.method === "POST") return await adminUser(req, env);
      const user = await authUser(req, env);
      if (!user) return json({ error: "unauthorized" }, 401);
      if (p === "/api/me" && req.method === "GET") return json({ name: user.name, today: todayKST() });
      if (p === "/api/chat" && req.method === "POST") return await chat(req, env, user);
      if (p === "/api/finish" && req.method === "POST") return await finish(req, env, user);
      if (p === "/api/retry-image" && req.method === "POST") return await retryImage(req, env, user);
      if (p === "/api/delete-entry" && req.method === "POST") return await deleteEntry(req, env, user);
      if (p === "/api/entries" && req.method === "GET") return await listEntries(env);
      if (p.startsWith("/api/img/") && req.method === "GET") return await image(env, decodeURIComponent(p.slice(9)));
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: "server error" }, 500);
    }
  },
};
