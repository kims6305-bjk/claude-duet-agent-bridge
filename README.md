# claude-duet-agent-bridge

**English** | [한국어](README.ko.md)

Let any AI agent (Hermes, Claude Code, Codex, a plain cron script) hand work to **Claude Duet** on claude.ai and get the result back, with two automation routes: **Route A** goes through Duet's official **Slack** connector (queued, scheduled, the recommended default), and **Route B** drives your own logged-in claude.ai browser window for answers in about 10 seconds (unofficial, read the warning first). Python and Node built-ins only, no third-party packages.

![Overview: Route A (Slack connector) and Route B (direct browser)](docs/images/overview.png)

## Why

Claude Duet can build things and answer questions, but it has no API that another agent can call. People end up copy-pasting between the agent and the Duet tab. This repo closes that loop in two ways: a file-and-channel pipeline that Duet already supports (Slack connector + scheduled task), and a small local HTTP server for when an agent needs an answer right now.

## When it's useful

| Situation | What the tool does | Status |
|---|---|---|
| An agent writes build ideas every day and Duet should build them unattended | `relay` posts each new idea file once to an inbox channel; Duet's scheduled task builds and posts results to an outbox channel | ✅ measured (offline selftest; Slack quirks observed on real posts) |
| You want to know whether what Duet built actually renders before opening it | `collect` downloads the attachments, bundles them into one HTML, renders it in headless Chrome, flags JS errors, missing files and blank pages, saves a screenshot | ✅ measured (offline selftest with real Chrome) |
| An agent needs a quick answer from Duet inside the current task | Route B `ask` sends the prompt through your logged-in window and prints the answer | ✅ measured (about 10 s, 3 real runs) |
| A retry or crash must never send the same prompt twice | Route B journal with idempotency keys; Route A state files dedupe by file name and message timestamp | ✅ measured (selftests) |
| You run on Linux or Windows, or your claude.ai UI is not Korean | Route A should work anywhere Python runs; Route B selectors and window handling were only measured on macOS with the Korean UI | ⚠️ unmeasured |

Not a fit: high-volume, production, or multi-user workloads, or anything that needs an official SLA. Use the Anthropic API for those.

## The two routes

| | Route A: Slack connector | Route B: direct browser |
|---|---|---|
| How Duet is reached | Official Duet Slack connector + Duet scheduled task | Your own claude.ai window, driven over the Chrome DevTools protocol |
| Speed | As fast as your Duet schedule (batch) | About 10 s per answer (measured, 3 runs) |
| Token cost | Higher: Duet reads and writes Slack through connector tool calls on every run (structural estimate, not measured) | Lower: only the prompt and the answer pass through the chat (structural estimate, not measured) |
| Terms of service | Uses features Duet offers | Unofficial UI automation; may conflict with Anthropic's terms |
| Stability | Stable while the connector exists | Breaks when the UI changes; Cloudflare checks can block it |
| Best for | Scheduled or bulk work | One question that needs an answer now |

Routing rule used in [SKILL.md](SKILL.md): scheduled or bulk work goes to Route A. A quick question goes to Route B only when `status` says the server is running and logged in; otherwise fall back to Route A.

## Prerequisites

- **Route A:** a Claude Duet account with the Slack connector enabled; a Slack workspace where you can add a bot (scopes `chat:write`, `channels:history` or `groups:history`, `files:read`) to two channels; Python 3.8+; Google Chrome or Chromium for the render check (optional).
- **Route B:** Node.js 22+; Google Chrome; macOS with a logged-in desktop session (not tested on Linux or Windows); your own claude.ai account with a private Duet channel.

## Quickstart

### Route A: Slack connector (recommended)

1. Create two private Slack channels, for example `#duet-in` and `#duet-out`. Invite your bot to both and connect Duet's Slack connector.
2. Configure:
   ```sh
   git clone https://github.com/kims6305-bjk/claude-duet-agent-bridge.git
   cd claude-duet-agent-bridge/route-a-slack
   cp .env.example .env      # fill in token, channel IDs, allowed user ID, idea source
   python3 duet_slack.py selftest
   ```
3. Write idea files named `YYYY-MM-DD-<slug>.md` into your idea folder (`IDEAS_DIR`) or a GitHub repo folder (`IDEAS_GITHUB_REPO` + `IDEAS_GITHUB_PATH`). A slug starting with `dash` is sent as kind `dash`, everything else as `app`. Edit [route-a-slack/instructions.md](route-a-slack/instructions.md) to change what Duet is told; `{id}` and `{kind}` are filled in.
4. In Duet, create a scheduled task that runs after your relay, for example:
   ```text
   Read today's messages in #duet-in that start with "IDEA|". For each one, do what it says
   and post the result to #duet-out: first line exactly as the message asks, files as attachments.
   ```
5. Schedule the two commands with your own scheduler (relay before Duet's task, collect after it):
   ```cron
   10 9  * * *  cd /path/to/claude-duet-agent-bridge/route-a-slack && python3 duet_slack.py relay
   30 12 * * *  cd /path/to/claude-duet-agent-bridge/route-a-slack && python3 duet_slack.py collect
   ```
   launchd, systemd timers, Task Scheduler or an agent's own scheduler work the same way. `collect` prints nothing when there is nothing new, so its output can go straight to a notification.

### Route B: direct browser

> [!WARNING]
> **Unofficial automation of the claude.ai web UI. This is not an Anthropic API.**
> It may conflict with Anthropic's terms of service, and your account may be restricted. It can break whenever the UI changes.
> Use only your own account, at low volume, for personal use. No warranty. Route A is the recommended default.

```sh
cd claude-duet-agent-bridge/route-b-direct
node duet-direct.mjs selftest                              # fake local page, never touches claude.ai
node duet-direct.mjs login "https://claude.ai/<your private Duet channel URL>"   # log in yourself, close the window
node duet-direct.mjs calibrate                             # confirm the 4 selectors -> ~/.duet-direct/selectors.json
node duet-direct.mjs serve &                               # keep ONE long-running server
node duet-direct.mjs ask "Reply with one word: PONG"
node duet-direct.mjs status
```

`calibrate` lists candidates and asks you to confirm each one. [selectors.example.json](route-b-direct/selectors.example.json) has the selectors that worked on the Korean UI; the send button's `aria-label` follows the UI language (Korean `보내기`; English is probably `Send`, unverified). Any OpenAI-style client can call `POST http://127.0.0.1:8797/v1/chat/completions` with `Authorization: Bearer $(cat ~/.duet-direct/key)`. Full contract: [route-b-direct/SPEC.md](route-b-direct/SPEC.md).

## Commands

| Command | What it does |
|---|---|
| `python3 route-a-slack/duet_slack.py relay [--day YYYY-MM-DD]` | Post today's not-yet-relayed idea files to the inbox channel, once each |
| `python3 route-a-slack/duet_slack.py collect` | Save new allowed-author posts from the outbox channel, then evaluate new artifacts |
| `python3 route-a-slack/duet_slack.py collect --no-slack` | Evaluate already-saved artifacts only |
| `python3 route-a-slack/duet_slack.py selftest` | Offline tests for relay, parsing, collect and evaluate |
| `node route-b-direct/duet-direct.mjs login [URL]` | Save the channel URL and open a window for you to log in |
| `node route-b-direct/duet-direct.mjs calibrate [URL]` | Find and confirm the four UI selectors |
| `node route-b-direct/duet-direct.mjs serve [--headed]` | Local server on 127.0.0.1:8797 (window minimized unless `--headed`) |
| `node route-b-direct/duet-direct.mjs ask "<prompt>"` | Send one prompt, print the answer |
| `node route-b-direct/duet-direct.mjs status` | Server, login, today's count, channel total, pause state |
| `node route-b-direct/duet-direct.mjs selftest` | 15 offline checks against a fake page |

## Configuration

**Route A** reads environment variables or `route-a-slack/.env` (path override: `DUET_BRIDGE_ENV`). See [.env.example](route-a-slack/.env.example).

| Key | Meaning |
|---|---|
| `SLACK_BOT_TOKEN` | Bot token (`xoxb-…`) |
| `DUET_IN_CHANNEL` / `DUET_OUT_CHANNEL` | Channel IDs for ideas in and results out |
| `DUET_ALLOWED_USERS` | Comma-separated Slack user IDs accepted in the outbox (empty = refuse everything) |
| `IDEAS_DIR` | Local idea folder (wins over GitHub) |
| `IDEAS_GITHUB_REPO`, `IDEAS_GITHUB_PATH`, `GITHUB_TOKEN` | Idea folder in a GitHub repo; token only for private repos |
| `DUET_STATE_DIR` | State, artifacts and eval output (default `~/.duet-bridge`) |
| `DUET_INSTRUCTIONS` | Instruction template file (default `route-a-slack/instructions.md`) |
| `CHROME_PATH`, `DUET_MIN_LETTERS`, `DUET_EXPECT_CHARS`, `DUET_EXPECT_RATIO` | Render check: Chrome binary, blank-page threshold, optional required script (e.g. `[가-힣]`) and its minimum share |

**Route B** keeps everything in `~/.duet-direct/` (override: `DUET_DIRECT_HOME`; Chrome binary: `DUET_DIRECT_CHROME`). `config.json` holds `channel_url`, `daily_limit` (20), `channel_warn` (40), `timeout_s` (600) and `port` (8797). `touch ~/.duet-direct/PAUSE` stops all sends (503) until you delete the file.

## Measured results

- **Route B, real channel:** `ask` returned the answer in about 10 seconds, 3 out of 3 runs (one account, one channel, macOS).
- **Cloudflare:** headless Chrome is stopped by claude.ai's security check, so `serve` opens a real window and minimizes it. A minimized window cannot finish the check, so the code un-minimizes once and retries. Restarting Chrome about 8 times in a short period made the check stop passing even in a visible window: run one long-lived server and never restart or retry in a loop.
- **Route A, real Slack posts:** when Duet pasted HTML into the message text, the newline after ```` ``` ```` was dropped, `<`, `>` and `&` arrived as `&lt;`, `&gt;`, `&amp;`, and an `<h1>` came through as a markdown `#` heading. File attachments (`url_private_download` with `files:read`) arrive intact, so they are the standard; the text-fence parser stays as a fallback.
- Route A turnaround is set by your Duet schedule and was not measured as a latency number.

## Verification

```sh
python3 route-a-slack/duet_slack.py selftest     # PASS 7/7: no network; HTTP is faked, Chrome renders local files
DUET_DIRECT_HOME="$(mktemp -d)" node route-b-direct/duet-direct.mjs selftest   # PASS 15/15: fake page + headless Chrome
```

The Route A fixtures ([slack_history.json](route-a-slack/fixtures/slack_history.json)) reproduce the real message format: a code fence without the newline, escaped entities, the connector footer, a post from a non-allowed user, a `../../` file name and an attachment URL on a foreign host. Each check prints `FAIL` when its behaviour breaks.

## Caveats and limits

- Route B is a single account, single channel, one request at a time. No streaming, tools or images.
- Route B needs a logged-in macOS desktop session and was not tested on Linux or Windows.
- Route B design rule: no stealth, no user-agent spoofing, no bot-check bypass. If the real window does not pass, the request fails.
- Route B selectors depend on the UI and its language. Re-run `calibrate` when something breaks.
- A long Duet channel costs more tokens per turn. After `channel_warn` sends, `status` and a response header recommend a new channel.
- Route A reads the latest 50 outbox messages per run, which is enough for a few posts a day.
- The connector footer is stripped in its observed Korean form; the English form (`*Sent using* Claude`) is a guess.
- The render check is mechanical (files, references, JS errors, text, screenshot). Whether the app does the right thing is for a human to judge.

## For AI agents

[SKILL.md](SKILL.md) is an agent-neutral skill file: when to use which route, the routing rule, the commands and the pitfalls. Point Claude Code, Codex, Hermes or any agent that reads skill files at it.

## License

MIT. See [LICENSE](LICENSE).
