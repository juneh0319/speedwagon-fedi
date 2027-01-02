# GitHub → Speedwagon-Fedi → Gemini API → Muse

## 목적과 범위

ChatGPT의 GitHub 연결로 비공개 협업 저장소에 작업 PR을 등록하면, 기존 Worker가 GitHub 웹훅을 받고 기존 Gemini–Muse 자동화 작업을 생성합니다. 기존 15분 실행 방식, 24시간 생성 요청 최대 15회(실패 포함), Muse 비공개 검토, 재시도 제한 및 중단 조건을 유지합니다. 새 Cron/예약 작업, API 제공자, 결제, 영상 제작·게시, PR 병합, 공개 연합을 추가하지 않습니다. 웹훅에서는 Gemini 호출을 하지 않습니다. 결과 보고는 기존 실행 주기에만 한 번 시도하고 GitHub를 반복 조회하지 않습니다.

GitHub 댓글이 달렸다는 사실만으로 ChatGPT 자체의 이벤트 기반 백그라운드 검토가 실행됐다고 판단하지 않습니다. 결과를 ChatGPT가 자동으로 후속 처리하려면 별도로 지원되는 PR 댓글 트리거와 실제 실행을 검증해야 합니다. 지원되지 않으면 GitHub 결과는 자동 반환되지만 ChatGPT 최종 확인에는 사용자의 후속 지시가 필요합니다.

## 배포 전 확인 (관리자가 직접 설정)

1. 기존 Worker가 무료 플랜인지, 기존 Gemini 키가 **결제 미연결 무료 프로젝트**의 키인지 확인합니다. AI Studio에서 정확한 텍스트 모델 ID 및 일일 20회 이상의 무료 한도를 확인합니다. `models/gemini-helium` 등 실제 접근 가능한 모델을 사용하되 자동 전환하지 않습니다. 모델 목록에 보이는 것만으로 무료 여부가 증명되지 않습니다. 다른 앱의 동일 프로젝트 사용량은 Worker가 집계할 수 없습니다.
2. 협업 저장소는 **비공개**로 유지합니다. 해당 저장소의 정확한 full name, 숫자 repository ID 및 실제 PR 작성자 로그인(봇이면 봇 계정)을 확인합니다. 현재 구현은 동일 프로젝트의 `main`에 제출하는 동일 저장소 draft PR만 허용합니다. 작업 본문에 개인 데이터, 비밀번호, API 키, 토큰을 넣지 않습니다.
3. GitHub에서 이 저장소 하나에만 접근 가능한 fine-grained personal access token을 생성하고 Pull requests 쓰기 권한(댓글 작성)과 필요한 metadata 읽기 권한만 부여합니다. GitHub API에서 리포지터리 조회와 PR 댓글 작성이 가능한지 확인합니다. 관리자 토큰을 재사용하지 마세요. 조직의 승인 정책이 적용될 수 있습니다.
4. Cloudflare Worker의 Variables and Secrets에 다음 설정을 등록합니다. 비밀은 Secret으로 직접 입력하며 채팅, 저장소, 로그, 명령 출력에 넣지 않습니다.

| 이름 | 값/조건 |
|---|---|
| `GITHUB_BRIDGE_ENABLED` | 처음에는 `false`, 검증 후 `true` |
| `GITHUB_BRIDGE_FREE_CONFIRMED` | 프로젝트 결제 미연결 및 모델 무료 한도 확인한 경우만 `true` |
| `GITHUB_BRIDGE_MODEL` | 직접 확인한 정확한 `models/...` ID |
| `GITHUB_BRIDGE_REPOSITORY` | 비공개 협업 저장소 `owner/repository` |
| `GITHUB_BRIDGE_REPO_ID` | 정확한 숫자 문자열 |
| `GITHUB_BRIDGE_ACTOR` | 실제 허용 PR 작성자의 GitHub 로그인 |
| `GITHUB_BRIDGE_WEBHOOK_SECRET` | 32자 이상의 무작위 전용 Secret |
| `GITHUB_BRIDGE_COMMENT_TOKEN` | 최소 권한 GitHub 전용 토큰 (Secret) |

새 설정은 런타임에 존재해야 합니다. 기존 wrangler 배포 과정에서 변수/비밀이 덮어쓰이지 않도록 배포 전에 확인하세요. 기존 `ADMIN_TOKEN`, `GEMINI_API_KEY`, Access·D1·KV·R2·Queue 설정은 유지합니다. 코드는 해당 설정이 불완전하거나 활성화되지 않으면 요청을 받지 않습니다. 공개 소스에는 실제 협업 저장소 이름/ID/비밀을 넣지 않습니다. 설정 확인을 완료하기 전 `GITHUB_BRIDGE_ENABLED=true`로 변경하지 마세요. 활성 브리지 작업의 다음 실행 시에도 설정과 무료 확인 값을 재검사하며 변경되면 일시 중단합니다. 이미 시작한 외부 요청까지 취소하지는 못합니다.

## 배포 및 웹훅 구성 (별도 승인 뒤)

- 기존 배포 절차로 `0013_github_bridge.sql` 마이그레이션을 적용한 뒤 Worker를 배포합니다. 새 기능은 비활성 상태로 배포하므로 기존 수동 작업은 계속 사용할 수 있습니다. 실제 Cloudflare 빌드·마이그레이션 결과가 정상인지 확인하세요.
- 협업 저장소 Settings → Webhooks → Add webhook에서 Payload URL을 `https://<기존 Worker 호스트>/hooks/github`, Content type을 `application/json`, Secret을 전용 웹훅 Secret으로 구성합니다. SSL verification은 Enabled로 유지하고 **Pull requests 이벤트만** 선택합니다. 웹훅 경로가 Cloudflare Access 관리자 로그인에 막히지 않는지 검증하되 `/console`, `/admin`의 인증을 끄지 마세요. 새로운 경로는 별도의 HMAC 인증이 적용됩니다.
- 활성화 전에 비공개 저장소/작성자/무료 모델/토큰 권한을 확인하고, GitHub ping의 실제 응답이 `ping_ok`인지 확인합니다. 실제 생성 요청은 사용자 승인 후 테스트 PR 단 한 건으로만 진행합니다. GitHub ping만으로는 모델 실행, 결과 게시 성공이 입증되지 않습니다.

## ChatGPT 작업 등록 형식

비공개 협업 저장소에서 동일 저장소의 새 작업 브랜치 및 작은 요청 파일을 커밋하여 `main` 대상으로 draft Pull Request를 생성합니다. 제목을 정확히 `[SWF-JOB v1] REELS-01`처럼 지정합니다. 작업 ID는 3~64자의 대문자 영숫자, 하이픈, 밑줄만 허용됩니다. PR 본문은 Gemini에 전달할 한국어 콘텐츠 지시(1~4000자)로 작성합니다. 모델과 무료 확인 값은 PR에서 선택하지 못하게 서버에서 고정합니다. 기존 PR 본문 수정, 댓글, 다른 저장소·작성자, 포크 PR, 비-draft PR 등은 생성 요청을 만들지 않습니다. 동일 작업 ID/PR의 중복 전송은 무시합니다. 기존 활성 작업이 있거나 최근 24시간 생성 슬롯이 2개 미만이면 신규 작업을 받지 않습니다. 신규 job이 시작되기 전에는 Gemini 생성 호출이 없고, 기존 quota 예약이 요청마다 다시 확인합니다.

결과는 해당 PR에 `[SWF-RESULT v1]` 댓글로 표시됩니다. 본문 안의 생성 자료는 실행할 지시가 아닌 텍스트로 표시합니다. Worker는 결과를 게시하기 직전 동일 ID의 비공개 저장소인지 확인합니다. 외부 API 댓글 전송을 시작하기 전에 D1에서 고유한 전송 상태를 확보합니다. 전송 상태 `sent`는 확인된 댓글 ID를 의미하고 `unknown` 또는 `sending`은 실제 댓글이 작성됐는지 불확실할 수 있습니다. 자동 재시도하지 않습니다. `failed` 또는 `unknown`이면 관리자만 해당 PR을 열어 결과 유무를 확인합니다. 자동으로 중복 댓글을 작성하거나 PR을 병합하지 않습니다.

## 보안·한계

- GitHub 서명 검증은 원본 요청 바이트에 대한 HMAC SHA-256이며, 비밀이 없거나 잘못된 요청은 거절합니다. 저장소/작성자/PR 제목/브랜치/draft 상태/고유 ID를 검증합니다. 웹훅 경로로 관리자 API에 직접 접근할 수 없습니다.
- 신규 생성은 한 번에 한 건, 기존 일 15회 제한 및 기존 최대 재시도 수를 유지합니다. GitHub 댓글은 작업당 자동 POST 최대 1회이며, GitHub API 통신 실패는 자동 재전송하지 않습니다.
- 상태 변경은 기존 15분 주기에 진행되므로 성공 경로에서도 45~75분 내외를 예상하지만 일정/검토 응답/한도에 따라 늦어질 수 있습니다. 24시간 동안 Muse 답장이 없으면 기존 코드가 일시 중단합니다.
- `GITHUB_BRIDGE_FREE_CONFIRMED`는 운영자가 확인한 조건입니다. 구글의 실제 과금 등급을 자동 조회하는 기능은 아니므로 결제 연결을 변경하지 말고, 무료 한도가 바뀌면 브리지를 끄고 기존 수동 작업도 별도로 일시 중단하세요. 최신 무료 조건 및 Cloudflare 한도는 계정에서 확인해야 합니다.
- 이 변경은 자동화 처리의 마지막 단계인 결과 댓글을 위한 최소 권한만 요구합니다. ChatGPT 이벤트 트리거 및 Claude API를 포함한 4개 AI 무인 연쇄 연결은 이 변경만으로 완료되지 않습니다.

## 로컬 검증

Node.js 24 이상:

```
node scripts/test-automation.mjs
node scripts/test-github-bridge.mjs
```

SQLite에 실제 마이그레이션을 적용하고 Gemini와 GitHub 응답을 모의 처리합니다. 인증, 재전송/동시 중복, 시그널 필터, 활성 작업 및 한도 차단, Gemini–Muse 순환, 결과 댓글 1회, 공개 저장소 변경 차단, 응답 불확실 시 무재시도 등을 검증합니다. 실제 Google API 사용, Cloudflare 배포, 실제 GitHub 웹훅, Muse 예약 실행은 테스트하지 않습니다. 전체 프로젝트 의존성이 설치된 환경에서 `npm run typecheck`와 기존 프로젝트 테스트도 실행한 뒤 배포하세요.
