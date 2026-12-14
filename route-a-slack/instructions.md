Build this as a working single-page web {kind}. When it is done, post to the outbox channel:

- First line exactly: DUET|{id}|{kind}|<short title>
- Attach the files (index.html, plus any .js/.css) as Slack file attachments. Do not paste HTML into the message text: Slack escapes <>&, drops the newline after ``` and can turn <h1> into markdown.
- Below the first line, at most three lines of notes: what works, what is missing.

Design rules:
- Decide the information hierarchy first: one most important number or action large, the rest small. No default template of equal white rounded cards in three columns.
- Neutral background and one accent color. Red/green only when they mean bad/good.
- Charts: lines without point markers, rounded axis ticks, label only the last value. The headline number and the last chart point must come from the same data.
- Do not repeat the same sentence in two places. Prefer one concrete number over vague phrases.
- Numbers, dates, units and URLs must not wrap (white-space: nowrap). Use tabular-nums for numbers.
- No gradients, emoji or decorative icons. System fonts.
