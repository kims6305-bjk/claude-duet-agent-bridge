# duet-direct: specification

This file is the contract `duet-direct.mjs` implements. When code and this file disagree, the code is right and this file gets fixed.

Purpose: an agent or script sends a prompt to one private Claude Duet channel and gets the finished answer back within seconds. For ad-hoc questions. Scheduled or bulk work belongs on Route A (Slack).

## Scope (minimal)
- One account, one channel, one request at a time. No account pool, no multiple channels, no streaming, no tool calls, no image input.

## Runtime
- Node.js 22 or newer, built-ins only (`fetch`, global `WebSocket`, `node:http`, `node:fs`, `node:child_process`).
- System Google Chrome with a dedicated profile folder `<home>/profile`. The DevTools port is opened on 127.0.0.1 only.
- State folder `<home>` = `$DUET_DIRECT_HOME` or `~/.duet-direct` (mode 0700). Secret files are 0600.
- `DUET_DIRECT_CHROME` overrides the Chrome binary path.

## Commands
1. `login [URL]`: saves the channel URL and opens a normal Chrome window on the dedicated profile. The human logs in. The program never handles passwords.
2. `calibrate [URL]`: opens the logged-in channel, lists candidate CSS selectors for the input box, the send button, the "generating" indicator and the answer bubble, asks the human to confirm each one, and writes `selectors.json`. When the UI changes, re-run only this (keep `serve` stopped: two Chromes cannot share one profile).
3. `serve [--headed]`: HTTP server on 127.0.0.1:`port` (default 8797). Claude.ai rejects headless Chrome (Cloudflare check), so serve opens a real window and minimizes it; `--headed` leaves it visible. Background throttling is disabled so the hidden window keeps running. If the channel does not open while minimized, the window is un-minimized once, the open is retried, and the window is minimized again.
4. `ask "<prompt>"`: sends the prompt to the local server and prints the answer to stdout. Exit code 1 on any error.
5. `status`: server running, logged in, today's count / daily limit, total sent in this channel, paused or not.
6. `selftest`: offline test against a fake local chat page with headless Chrome. Never touches claude.ai.

## Design rule
No stealth: no user-agent spoofing, no fingerprint patching, no bot-check bypass. If Cloudflare does not let the real window through, the request fails.

## HTTP
- Auth: `Authorization: Bearer <key>`. The key is created on first run in `<home>/key` (0600). Missing or wrong key: 401.
- `POST /v1/chat/completions`: OpenAI-style, text only. Only the last `user` message is sent to Duet. `stream=true`, `tools`/`functions`/`tool_choice`, or non-text content parts: 400. Body over 1 MB: 413. Invalid JSON: 400 `bad_json`.
- Response: `model` is `"duet-direct"`, `usage` is `null` (no invented numbers).
- `GET /health`: no auth, returns `{ok, logged_in, busy}` only.

## Journal (no duplicate sends)
- `<home>/journal.jsonl`, append-only, one line per transition: `{id, key, state, prompt_sha256, answer?, ts}`.
- Idempotency key = the `Idempotency-Key` header, else the sha256 of the prompt.
- States: `queued -> sent -> done | failed | uncertain`.
- Same key `done`: return the stored answer. `queued`, `sent` or `uncertain`: never resend, return 409 `duplicate` with the state. Only `failed` (failed before sending) may be retried.
- On server start, leftover `sent` becomes `uncertain` and leftover `queued` becomes `failed`.

## Browser steps
1. Open the channel URL. If the page is a login page: `login_required` (503), nothing sent.
2. If the input box already contains a draft: `draft_present` (409), nothing sent.
3. Count answer bubbles; wait until the count is stable for 1.5 s (older messages can load late).
4. Insert the prompt, mark the journal `sent`, click send.
5. Done when there are new bubbles, no visible non-empty "generating" element, and the joined text of all new bubbles has not changed for 3 s.
6. Wait limit `timeout_s` (default 600). Over it: `uncertain` (504), never resent.
7. The answer is the text of every bubble added after the send, joined with blank lines (Duet splits one answer over several bubbles).

## Guards
- Daily limit (local calendar day) `daily_limit`, default 20. Over it: 429.
- `<home>/PAUSE` exists: every send is refused with 503.
- More than `channel_warn` (default 40) sends recorded in the journal: header `X-Duet-Channel-Notice: new-channel-recommended` and a note in `status`. A long channel history costs more tokens per turn and can bleed into answers. To reset the count after moving to a new channel, archive `journal.jsonl`.
- Config lives in `<home>/config.json`: `channel_url`, `daily_limit`, `channel_warn`, `timeout_s`, `port`.

## Errors
| HTTP | `error.type` | When |
|---|---|---|
| 400 | `bad_json`, `bad_request`, `unsupported` | invalid body, no user message / empty prompt, stream/tools/images |
| 401 | `unauthorized` | missing or wrong key |
| 404 | `not_found` | other paths |
| 409 | `duplicate`, `draft_present` | same key not retryable; draft in input |
| 413 | `too_large` | body over 1 MB |
| 429 | `daily_limit` | daily limit reached |
| 503 | `paused`, `login_required` | PAUSE file; login page |
| 504 | `uncertain` | sent but no finished answer in time |
| 500 | `error` | anything else |

## Verification
`node duet-direct.mjs selftest` runs 15 checks against a fake page (send/answer, same-key replay, sha256 key, draft refusal, login page, timeout -> uncertain, retry after failed, PAUSE, daily limit, channel notice, 401, 400, file modes, health, restart recovery). The last line is `PASS n/n`; any broken behaviour prints `FAIL`.
