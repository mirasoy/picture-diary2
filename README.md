# 그림일기

Cloudflare Workers + D1 (글과 그림 모두 D1에 저장, 테이블은 첫 요청 때 자동 생성). 휴대폰 브라우저만으로 배포 가능.

## 배포 (브라우저만)
1. 이 저장소가 GitHub 공개(public) 저장소여야 함.
2. 아래 주소를 열고 Cloudflare 로그인:
   https://deploy.workers.cloudflare.com/?url=<이 저장소 URL>
3. 설정 화면에서 ANTHROPIC_API_KEY, OPENAI_API_KEY, ADMIN_KEY 입력 후 배포.
   - 이 저장소에는 비밀값이 없음. 키는 이 화면에만 입력할 것.
4. 배포 후 https://<워커주소>/admin.html 에서 친구 계정 생성 (ADMIN_KEY 필요).

## 되돌리기
- 계정 PIN 변경/잠금 해제: admin.html 에서 같은 이름으로 다시 저장.
- 전체 철거: Cloudflare 대시보드에서 Worker, D1(picture-diary-db) 삭제.
