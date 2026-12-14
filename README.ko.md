# claude-duet-agent-bridge

[English](README.md) | **한국어**

어떤 AI 에이전트(Hermes, Claude Code, Codex, 단순 cron 스크립트)든 claude.ai의 **Claude Duet**에 일을 넘기고 결과를 돌려받게 하는 자동화 도구입니다. 길은 두 가지입니다. **Route A**는 Duet의 공식 **Slack** 커넥터를 거칩니다(대기열·예약 실행, 기본 추천). **Route B**는 내가 로그인한 claude.ai 브라우저 창을 직접 조작해 약 10초 만에 답을 받습니다(비공식, 경고를 먼저 읽으세요). Python·Node 내장 기능만 쓰고 외부 패키지는 없습니다.

![개요: Route A(Slack 커넥터)와 Route B(브라우저 직결)](docs/images/overview.ko.png)

## 왜 만들었나

Claude Duet은 무언가를 만들고 질문에 답할 수 있지만, 다른 에이전트가 부를 수 있는 API가 없습니다. 그래서 에이전트와 Duet 탭 사이를 사람이 복사·붙여넣기로 오가게 됩니다. 이 레포는 그 고리를 두 방식으로 닫습니다. Duet이 이미 지원하는 파일·채널 파이프라인(Slack 커넥터 + 예약 작업)과, 에이전트가 지금 당장 답이 필요할 때 쓰는 작은 로컬 HTTP 서버입니다.

## 언제 유용한가

| 이럴 때 | 도구가 하는 일 | 상태 |
|---|---|---|
| 에이전트가 매일 만들 아이디어를 쓰고, Duet이 사람 없이 만들어 줬으면 할 때 | `relay`가 새 아이디어 파일을 입력 채널에 한 번씩 올리고, Duet 예약 작업이 만들어 결과 채널에 올림 | ✅ 실측(오프라인 자체검사, 실제 Slack 글에서 함정 관찰) |
| Duet이 만든 결과물이 열어 보기 전에 제대로 뜨는지 알고 싶을 때 | `collect`가 첨부파일을 받아 HTML 한 장으로 묶고 headless Chrome으로 렌더해 JS 오류·빠진 파일·빈 화면을 표시하고 스크린샷을 저장 | ✅ 실측(실제 Chrome으로 오프라인 자체검사) |
| 에이전트가 작업 도중 Duet에게 짧은 답을 바로 받아야 할 때 | Route B `ask`가 로그인된 창으로 프롬프트를 보내고 답을 출력 | ✅ 실측(약 10초, 실제 3회) |
| 재시도·중단이 있어도 같은 프롬프트를 두 번 보내면 안 될 때 | Route B는 멱등 키 원장, Route A는 파일 이름·메시지 타임스탬프로 중복 제거 | ✅ 실측(자체검사) |
| Linux·Windows에서 돌리거나 claude.ai 화면이 한국어가 아닐 때 | Route A는 Python이 도는 곳이면 동작할 것으로 봄. Route B 선택자·창 처리는 macOS 한국어 화면에서만 실측 | ⚠️ 미실측 |

안 맞는 경우: 대량·운영·여러 사용자 작업, 공식 SLA가 필요한 일. 그런 경우는 Anthropic API를 쓰세요.

## 두 경로 비교

| | Route A: Slack 커넥터 | Route B: 브라우저 직결 |
|---|---|---|
| Duet에 닿는 방법 | 공식 Duet Slack 커넥터 + Duet 예약 작업 | 내 claude.ai 창을 Chrome DevTools 프로토콜로 조작 |
| 속도 | Duet 예약 주기만큼(일괄 처리) | 답 1건 약 10초(실측 3회) |
| 토큰 비용 | 더 큼: 매번 Duet이 커넥터 도구 호출로 Slack을 읽고 씀(구조상 추정, 미측정) | 더 작음: 프롬프트와 답만 채팅을 지나감(구조상 추정, 미측정) |
| 이용약관 | Duet이 제공하는 기능을 사용 | 비공식 UI 자동화, Anthropic 약관과 충돌할 수 있음 |
| 안정성 | 커넥터가 있는 한 안정적 | UI가 바뀌면 깨짐, Cloudflare 확인에 막힐 수 있음 |
| 잘 맞는 일 | 예약·대량 작업 | 지금 답이 필요한 질문 하나 |

[SKILL.md](SKILL.md)의 분기 규칙: 예약·대량 작업은 Route A로 보냅니다. 짧은 질문은 `status`가 서버 실행 중·로그인 됨일 때만 Route B로 보내고, 아니면 Route A로 돌립니다.

## 준비물

- **Route A:** Slack 커넥터를 켠 Claude Duet 계정, 봇(권한 `chat:write`, `channels:history` 또는 `groups:history`, `files:read`)을 두 채널에 넣을 수 있는 Slack 워크스페이스, Python 3.8+, 렌더 점검용 Google Chrome 또는 Chromium(선택).
- **Route B:** Node.js 22+, Google Chrome, 데스크톱에 로그인된 macOS 세션(Linux·Windows 미시험), 비공개 Duet 채널이 있는 내 claude.ai 계정.

## 빠른 시작

### Route A: Slack 커넥터 (추천)

1. 비공개 Slack 채널 두 개를 만듭니다. 예: `#duet-in`, `#duet-out`. 두 채널에 봇을 초대하고 Duet의 Slack 커넥터를 연결합니다.
2. 설정합니다:
   ```sh
   git clone https://github.com/kims6305-bjk/claude-duet-agent-bridge.git
   cd claude-duet-agent-bridge/route-a-slack
   cp .env.example .env      # 토큰, 채널 ID, 허용 사용자 ID, 아이디어 위치를 채움
   python3 duet_slack.py selftest
   ```
3. 아이디어 파일을 `YYYY-MM-DD-<slug>.md` 이름으로 아이디어 폴더(`IDEAS_DIR`)나 GitHub 레포 폴더(`IDEAS_GITHUB_REPO` + `IDEAS_GITHUB_PATH`)에 씁니다. slug가 `dash`로 시작하면 종류 `dash`, 나머지는 `app`으로 보냅니다. Duet에게 줄 지시문은 [route-a-slack/instructions.md](route-a-slack/instructions.md)에서 고칩니다. `{id}`와 `{kind}`는 자동으로 채워집니다.
4. Duet에서 relay 다음 시각에 도는 예약 작업을 만듭니다. 예:
   ```text
   #duet-in에서 오늘 올라온 "IDEA|"로 시작하는 메시지를 읽어라. 메시지마다 지시대로 만들고
   결과를 #duet-out에 올려라. 첫 줄은 메시지가 요구한 형식 그대로, 파일은 첨부로.
   ```
5. 두 명령을 내 스케줄러에 등록합니다(relay는 Duet 작업 전, collect는 그 후):
   ```cron
   10 9  * * *  cd /path/to/claude-duet-agent-bridge/route-a-slack && python3 duet_slack.py relay
   30 12 * * *  cd /path/to/claude-duet-agent-bridge/route-a-slack && python3 duet_slack.py collect
   ```
   launchd, systemd 타이머, 작업 스케줄러, 에이전트 자체 스케줄러도 같은 방식입니다. `collect`는 새것이 없으면 아무것도 출력하지 않으므로 출력을 그대로 알림으로 보내도 됩니다.

### Route B: 브라우저 직결

> [!WARNING]
> **claude.ai 웹 화면을 비공식으로 자동화합니다. Anthropic API가 아닙니다.**
> Anthropic 이용약관과 충돌할 수 있고, 계정이 제한될 위험이 있습니다. UI가 바뀌면 언제든 깨질 수 있습니다.
> 본인 계정으로만, 적은 양으로, 개인 용도로만 쓰세요. 보증은 없습니다. 기본 추천은 Route A입니다.

```sh
cd claude-duet-agent-bridge/route-b-direct
node duet-direct.mjs selftest                              # 로컬 가짜 페이지, claude.ai에 접속하지 않음
node duet-direct.mjs login "https://claude.ai/<내 비공개 Duet 채널 주소>"   # 직접 로그인한 뒤 창 닫기
node duet-direct.mjs calibrate                             # 선택자 4개 확인 -> ~/.duet-direct/selectors.json
node duet-direct.mjs serve &                               # 오래 도는 서버 하나만 유지
node duet-direct.mjs ask "Reply with one word: PONG"
node duet-direct.mjs status
```

`calibrate`는 후보를 보여 주고 하나씩 확인받습니다. [selectors.example.json](route-b-direct/selectors.example.json)에는 한국어 화면에서 동작한 선택자가 있습니다. 전송 버튼의 `aria-label`은 UI 언어를 따릅니다(한국어 `보내기`, 영어는 `Send`일 가능성이 높지만 미확인). OpenAI 형식 클라이언트라면 `Authorization: Bearer $(cat ~/.duet-direct/key)`로 `POST http://127.0.0.1:8797/v1/chat/completions`를 부를 수 있습니다. 전체 계약: [route-b-direct/SPEC.md](route-b-direct/SPEC.md).

## 명령

| 명령 | 하는 일 |
|---|---|
| `python3 route-a-slack/duet_slack.py relay [--day YYYY-MM-DD]` | 오늘 날짜의 아직 안 보낸 아이디어 파일을 입력 채널에 한 번씩 올림 |
| `python3 route-a-slack/duet_slack.py collect` | 결과 채널의 허용 작성자 새 글을 저장한 뒤 새 결과물을 점검 |
| `python3 route-a-slack/duet_slack.py collect --no-slack` | 이미 저장된 결과물만 점검 |
| `python3 route-a-slack/duet_slack.py selftest` | relay·파싱·collect·점검 오프라인 시험 |
| `node route-b-direct/duet-direct.mjs login [URL]` | 채널 주소를 저장하고 로그인용 창을 엶 |
| `node route-b-direct/duet-direct.mjs calibrate [URL]` | UI 선택자 4개를 찾아 확인 |
| `node route-b-direct/duet-direct.mjs serve [--headed]` | 127.0.0.1:8797 로컬 서버(`--headed`가 없으면 창 최소화) |
| `node route-b-direct/duet-direct.mjs ask "<prompt>"` | 프롬프트 하나를 보내고 답을 출력 |
| `node route-b-direct/duet-direct.mjs status` | 서버, 로그인, 오늘 건수, 채널 누적, 일시정지 상태 |
| `node route-b-direct/duet-direct.mjs selftest` | 가짜 페이지로 오프라인 점검 15개 |

## 설정

**Route A**는 환경변수나 `route-a-slack/.env`를 읽습니다(경로 변경: `DUET_BRIDGE_ENV`). [.env.example](route-a-slack/.env.example)을 보세요.

| 키 | 뜻 |
|---|---|
| `SLACK_BOT_TOKEN` | 봇 토큰(`xoxb-…`) |
| `DUET_IN_CHANNEL` / `DUET_OUT_CHANNEL` | 아이디어 입력·결과 출력 채널 ID |
| `DUET_ALLOWED_USERS` | 결과 채널에서 받아들일 Slack 사용자 ID, 쉼표 구분(비우면 전부 거절) |
| `IDEAS_DIR` | 로컬 아이디어 폴더(GitHub보다 우선) |
| `IDEAS_GITHUB_REPO`, `IDEAS_GITHUB_PATH`, `GITHUB_TOKEN` | GitHub 레포 안 아이디어 폴더, 토큰은 비공개 레포일 때만 |
| `DUET_STATE_DIR` | 상태·결과물·점검 출력 위치(기본 `~/.duet-bridge`) |
| `DUET_INSTRUCTIONS` | 지시문 템플릿 파일(기본 `route-a-slack/instructions.md`) |
| `CHROME_PATH`, `DUET_MIN_LETTERS`, `DUET_EXPECT_CHARS`, `DUET_EXPECT_RATIO` | 렌더 점검: Chrome 경로, 빈 화면 기준, 선택 사항인 필수 문자(예: `[가-힣]`)와 최소 비율 |

**Route B**는 모든 것을 `~/.duet-direct/`에 둡니다(변경: `DUET_DIRECT_HOME`, Chrome 경로: `DUET_DIRECT_CHROME`). `config.json`에 `channel_url`, `daily_limit`(20), `channel_warn`(40), `timeout_s`(600), `port`(8797)가 있습니다. `touch ~/.duet-direct/PAUSE`를 하면 파일을 지울 때까지 모든 전송이 멈춥니다(503).

## 실제로 써본 결과

- **Route B, 실제 채널:** `ask`가 약 10초 만에 답을 돌려줬습니다. 3회 중 3회 성공(계정 1개, 채널 1개, macOS).
- **Cloudflare:** headless Chrome은 claude.ai 보안 확인에 막힙니다. 그래서 `serve`는 진짜 창을 띄운 뒤 최소화합니다. 최소화된 창에서는 확인이 끝나지 않아서, 코드가 창을 한 번 펴고 다시 시도합니다. 짧은 시간에 Chrome을 8번쯤 다시 켜자 보이는 창에서도 확인이 통과되지 않았습니다. 서버는 하나를 오래 켜 두고, 반복해서 재시작·재시도하지 마세요.
- **Route A, 실제 Slack 글:** Duet이 HTML을 메시지 본문에 붙여 넣으면 ```` ``` ```` 뒤 줄바꿈이 사라지고, `<`, `>`, `&`가 `&lt;`, `&gt;`, `&amp;`로 오고, `<h1>`이 마크다운 `#` 제목으로 바뀌었습니다. 첨부파일(`url_private_download` + `files:read`)은 그대로 오므로 첨부를 표준으로 삼고, 본문 코드 블록 파서는 대체 경로로 남겼습니다.
- Route A 처리 시간은 Duet 예약 주기가 정하며, 지연 시간 숫자로는 재지 않았습니다.

## 검증 명령

```sh
python3 route-a-slack/duet_slack.py selftest     # PASS 7/7: 네트워크 없음, HTTP는 가짜, Chrome은 로컬 파일만 렌더
DUET_DIRECT_HOME="$(mktemp -d)" node route-b-direct/duet-direct.mjs selftest   # PASS 15/15: 가짜 페이지 + headless Chrome
```

Route A 픽스처([slack_history.json](route-a-slack/fixtures/slack_history.json))는 실제 메시지 형식을 재현합니다. 줄바꿈 없는 코드 블록, 이스케이프된 문자, 커넥터 꼬리말, 허용되지 않은 사용자의 글, `../../` 파일 이름, 다른 호스트의 첨부 주소가 들어 있습니다. 동작이 깨지면 해당 항목이 `FAIL`을 출력합니다.

## 주의할 점과 한계

- Route B는 계정 1개, 채널 1개, 한 번에 1건입니다. 스트리밍·도구·이미지는 없습니다.
- Route B는 데스크톱에 로그인된 macOS 세션이 필요하고 Linux·Windows에서는 시험하지 않았습니다.
- Route B 설계 원칙: 위장 없음, user-agent 조작 없음, 봇 확인 우회 없음. 진짜 창이 통과하지 못하면 요청은 실패합니다.
- Route B 선택자는 UI와 UI 언어에 따라 달라집니다. 깨지면 `calibrate`를 다시 돌리세요.
- Duet 채널 기록이 길면 턴마다 토큰이 늘어납니다. `channel_warn`건을 넘으면 `status`와 응답 헤더가 새 채널을 권합니다.
- Route A는 실행마다 결과 채널의 최근 50개 메시지를 읽습니다. 하루 몇 건이면 충분합니다.
- 커넥터 꼬리말은 관찰된 한국어 형태로 지웁니다. 영어 형태(`*Sent using* Claude`)는 추정입니다.
- 렌더 점검은 기계 점검(파일, 참조, JS 오류, 글자, 스크린샷)입니다. 앱이 제대로 동작하는지는 사람이 판단합니다.

## AI 에이전트용

[SKILL.md](SKILL.md)는 특정 에이전트에 묶이지 않은 스킬 파일입니다. 어느 경로를 언제 쓰는지, 분기 규칙, 명령, 함정이 들어 있습니다. Claude Code, Codex, Hermes 등 스킬 파일을 읽는 에이전트에게 이 파일을 알려 주세요.

## 라이선스

MIT. [LICENSE](LICENSE)를 보세요.
