---
name: claude-duet-agent-bridge
description: Use when an agent must hand work to Claude Duet (claude.ai). Route A = Slack connector (scheduled/bulk), Route B = local browser bridge (quick answer, unofficial).
---

# claude-duet-agent-bridge

Two ways for an agent to reach Claude Duet. Paths below are relative to the repository root.

> **Route B warning:** unofficial automation of the claude.ai web UI, not an Anthropic API. It may conflict with Anthropic's terms; the account may be restricted; it breaks when the UI changes. Owner's own account only, low volume, personal use, no warranty. Route A is the default.

## Routing rule

1. Scheduled, recurring or bulk work (build N things, daily jobs) -> **Route A**.
2. A single question that needs an answer inside the current task -> run `node route-b-direct/duet-direct.mjs status`.
   - `server: running` and `logged in: yes` -> **Route B** `ask`.
   - Anything else -> do not start, log in or restart the browser yourself; queue the request on **Route A** and tell the user.
3. Never use Route B for loops, batches, or more than a handful of requests per day.

## Route A: Slack connector

- Queue work: write `YYYY-MM-DD-<slug>.md` into the idea folder (`IDEAS_DIR`) or the GitHub idea folder; slug starting with `dash` = kind `dash`, else `app`.
- `python3 route-a-slack/duet_slack.py relay` posts today's new idea files to the inbox channel, once each (state: `$DUET_STATE_DIR/relayed.json`).
- Duet's own scheduled task builds and posts to the outbox channel: first line `DUET|YYYY-MM-DD-<slug>|app or dash|title`, files as attachments.
- `python3 route-a-slack/duet_slack.py collect` saves new posts from allowed authors to `$DUET_STATE_DIR/artifacts/<id>/`, then prints a render-check summary (silent if nothing new). Report the `file:` paths to the user.
- What Duet is told lives in `route-a-slack/instructions.md` (`{id}`, `{kind}` placeholders). Edit that file, not the code.
- Scheduling is the user's scheduler (cron, launchd, systemd, an agent scheduler): relay before Duet's task, collect after it.

## Route B: direct browser

- `node route-b-direct/duet-direct.mjs ask "<prompt>"` prints the answer; exit code 1 on error. Typical answer time is about 10 s.
- Or HTTP: `POST http://127.0.0.1:8797/v1/chat/completions` with `Authorization: Bearer <~/.duet-direct/key>`; text only, no streaming, no tools. Send an `Idempotency-Key` header for retries.
- Status codes to act on: 409 `duplicate` (already sent: never resend, report), 503 `login_required` / `paused`, 429 `daily_limit`, 504 `uncertain` (sent, no answer yet: do not resend; check the Duet channel).
- `login`, `calibrate` and `serve` are for the human. An agent must not run them unattended.

## Pitfalls

- Slack text mangles code: no newline after ```, `<>&` escaped, `<h1>` turned into `#`. Results must come as file attachments (`files:read` scope); the text-fence parser is only a fallback.
- `DUET_ALLOWED_USERS` empty = every outbox post is refused. Attachment file names are reduced to their base name and only downloaded from `files.slack.com`.
- Route B: Cloudflare blocks headless Chrome; the server runs a real, minimized window and needs a logged-in macOS desktop session. Restarting Chrome many times in a short period (about 8 observed) makes the check stop passing even in a visible window. Keep one long-running server; never restart or retry in a loop.
- Route B design rule: no stealth, no user-agent spoofing, no bot-check bypass.
- Selectors depend on the UI language (the send button's `aria-label`). English UI selectors are unverified; the human re-runs `calibrate` when sends fail.
- After `channel_warn` sends the server recommends a new Duet channel (long history = more tokens per turn).

## Verify

```sh
python3 route-a-slack/duet_slack.py selftest                                  # PASS 7/7, offline
DUET_DIRECT_HOME="$(mktemp -d)" node route-b-direct/duet-direct.mjs selftest  # PASS 15/15, fake page, never claude.ai
```
