#!/usr/bin/env python3
"""Route A: hand work to Claude Duet through the official Slack connector.

  python3 duet_slack.py relay [--day YYYY-MM-DD]   post today's idea files to the inbox channel (once each)
  python3 duet_slack.py collect [--no-slack]       pull Duet's posts from the outbox channel, save, render-check
  python3 duet_slack.py selftest                   offline tests (no network)

Config comes from environment variables or a .env file next to this script (see .env.example).
Stdlib only, Python 3.8+. Run it from your own scheduler (cron, launchd, Task Scheduler, an agent).
"""
import base64, contextlib, io, json, os, re, shutil, subprocess, sys, tempfile, urllib.parse, urllib.request
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent


# ---------- config ----------
def load_env(path=None):
    """Read KEY=VALUE lines into os.environ. Real environment variables win."""
    p = Path(path or os.environ.get("DUET_BRIDGE_ENV") or HERE / ".env").expanduser()
    if p.exists():
        for line in p.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip("\"'"))


def cfg(key, default=""):
    return os.environ.get(key, default).strip()


def need(key):
    v = cfg(key)
    if not v:
        raise SystemExit("%s is not set (see .env.example)" % key)
    return v


def state_dir():
    return Path(cfg("DUET_STATE_DIR") or str(Path.home() / ".duet-bridge")).expanduser()


# ---------- HTTP: one seam, replaced by selftest ----------
def http(url, data=None, headers=None):
    with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers or {}), timeout=30) as r:
        return r.read()


def slack(method, **params):
    d = json.loads(http("https://slack.com/api/" + method, urllib.parse.urlencode(params).encode(),
                        {"Authorization": "Bearer " + need("SLACK_BOT_TOKEN")}))
    if not d.get("ok"):
        raise RuntimeError("slack %s: %s" % (method, d.get("error")))
    return d


# ---------- relay: ideas -> inbox channel ----------
IDEA = re.compile(r"^(\d{4}-\d\d-\d\d)-([a-z0-9][a-z0-9-]{0,29})\.md$")


def list_ideas():
    """{file name: loader()} from IDEAS_DIR (local folder) or IDEAS_GITHUB_REPO (+ IDEAS_GITHUB_PATH)."""
    if cfg("IDEAS_DIR"):
        d = Path(cfg("IDEAS_DIR")).expanduser()
        return {p.name: (lambda p=p: p.read_text(encoding="utf-8")) for p in d.glob("*.md")}
    repo = cfg("IDEAS_GITHUB_REPO")
    if not repo:
        raise SystemExit("set IDEAS_DIR or IDEAS_GITHUB_REPO (see .env.example)")
    hdr = {"Accept": "application/vnd.github+json", "User-Agent": "claude-duet-agent-bridge"}
    if cfg("GITHUB_TOKEN"):
        hdr["Authorization"] = "Bearer " + cfg("GITHUB_TOKEN")
    items = json.loads(http("https://api.github.com/repos/%s/contents/%s" % (repo, cfg("IDEAS_GITHUB_PATH").strip("/")), headers=hdr))
    return {x["name"]: (lambda u=x["url"]: base64.b64decode(json.loads(http(u, headers=hdr))["content"]).decode("utf-8"))
            for x in items if x.get("type") == "file"}


def pick(names, day, done):
    """Idea files dated `day` that were not relayed yet, sorted."""
    return [n for n in sorted(names) if IDEA.match(n) and IDEA.match(n).group(1) == day and n not in done]


def kind_of(slug):
    return "dash" if slug.startswith("dash") else "app"


def relay(day=None):
    day = day or date.today().isoformat()
    channel = need("DUET_IN_CHANNEL")
    sf = state_dir() / "relayed.json"
    done = set(json.loads(sf.read_text())) if sf.exists() else set()
    ideas = list_ideas()
    tpl = Path(cfg("DUET_INSTRUCTIONS") or str(HERE / "instructions.md")).expanduser().read_text(encoding="utf-8")
    if not any(IDEA.match(n) and n.startswith(day) for n in ideas):
        print("no idea files for %s" % day, file=sys.stderr)
    for n in pick(ideas, day, done):
        aid = n[:-3]
        kind = kind_of(aid[11:])
        text = "IDEA|%s|%s\n%s\n\n%s" % (aid, kind, tpl.replace("{id}", aid).replace("{kind}", kind).strip(), ideas[n]())
        slack("chat.postMessage", channel=channel, text=text, unfurl_links="false")
        done.add(n)  # save after every post: a crash never re-posts what already went out
        sf.parent.mkdir(parents=True, exist_ok=True)
        sf.write_text(json.dumps(sorted(done)))
        print("relayed %s" % n)


# ---------- collect: outbox channel -> artifacts/<id>/ ----------
HEAD = re.compile(r"DUET\|(\d{4}-\d\d-\d\d-[a-z0-9-]{1,30})\|(app|dash)\|([^\n|]{1,80})")
# Connector footer. The Korean form was observed; the English form is an UNVERIFIED guess.
TAIL = re.compile(r"\s*\*(?:다음을 사용하여 보냄|Sent using)\*\s*Claude")
OK_EXT = {".html", ".js", ".css", ".json", ".svg", ".md"}
FILE_HOST = "https://files.slack.com/"  # never send the bot token anywhere else


def parse_msg(text):
    """'DUET|<id>|app|title' header + optional ``` block -> (id, meta, {file: body}) or None."""
    text = text.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")  # Slack escapes <>&
    text = TAIL.sub("", text)
    h = HEAD.search(text)
    if not h:
        return None
    files = {}
    code = re.search(r"```(?:html)?[ \t]*\n?(.*?)```", text, flags=re.S)  # Slack drops the newline after ```
    if code:
        files["index.html"] = code.group(1)
    notes = re.sub(r"```.*?```", "", text[h.end():], flags=re.S).strip()
    return h.group(1), {"kind": h.group(2), "title": h.group(3).strip(), "notes": notes, "via": "slack"}, files


def collect(arts):
    """Save new outbox posts. Only DUET_ALLOWED_USERS, dedupe by message ts, id collisions get a suffix.
    ponytail: reads the latest 50 messages each run; store an `oldest` cursor if volume grows."""
    allowed = {u.strip() for u in cfg("DUET_ALLOWED_USERS").split(",") if u.strip()}
    if not allowed:
        raise SystemExit("DUET_ALLOWED_USERS is empty: refusing to accept posts from anyone")
    auth = {"Authorization": "Bearer " + need("SLACK_BOT_TOKEN")}
    d = slack("conversations.history", channel=need("DUET_OUT_CHANNEL"), limit=50)
    arts.mkdir(parents=True, exist_ok=True)
    seen = {json.loads(x.read_text(encoding="utf-8")).get("slack_ts") for x in arts.glob("*/_meta.json")}
    saved = []
    for m in reversed(d.get("messages", [])):  # API returns newest first
        p = parse_msg(m.get("text", "")) if m.get("user") in allowed else None
        if not p or m.get("ts") in seen:
            continue
        aid, meta, files = p
        for f in m.get("files", []):
            name = Path(f.get("name", "")).name  # path traversal guard
            url = f.get("url_private_download", "")
            if name and not name.startswith(".") and Path(name).suffix.lower() in OK_EXT and url.startswith(FILE_HOST):
                files[name] = http(url, headers=auth).decode("utf-8", "replace")
        if not files:
            continue
        if (arts / aid).exists():
            aid += "-" + m["ts"].replace(".", "")[-6:]
        dst = arts / aid
        dst.mkdir(parents=True)
        for name, body in files.items():
            (dst / name).write_text(body, encoding="utf-8")
        (dst / "_meta.json").write_text(json.dumps(dict(meta, slack_ts=m["ts"]), ensure_ascii=False), encoding="utf-8")
        seen.add(m["ts"])
        saved.append(aid)
    return saved


# ---------- evaluate: bundle + headless Chrome ----------
LEFT = r'<link\b[^>]*rel=["\']?stylesheet[^>]*href=["\'](?!https?:|//)[^"\']+|<script\b[^>]*src=["\'](?!https?:|//)[^"\']+'


def bundle(app):
    """Inline local <link rel=stylesheet> and <script src> into one HTML string; drop CSP meta.
    ponytail: no image/font inlining; add data: URIs if artifacts start shipping local images."""
    idx = app / "index.html"
    html = idx.read_text(encoding="utf-8", errors="replace")

    def local(href):
        if re.match(r"^(https?:)?//|^data:", href):
            return None
        f = (app / href.split("?")[0].split("#")[0].lstrip("/")).resolve()
        return f.read_text(encoding="utf-8", errors="replace") if f.is_file() and app.resolve() in f.parents else None

    html = re.sub(r'<meta[^>]+http-equiv=["\']?Content-Security-Policy[^>]*>', "", html, flags=re.I)

    def css(m):
        h = re.search(r'href=["\']([^"\']+)', m.group(0))
        t = local(h.group(1)) if h else None
        return "<style>\n%s\n</style>" % t if t is not None else m.group(0)

    def js(m):
        t = local(m.group(2))
        if t is None:
            return m.group(0)
        mod = ' type="module"' if "module" in m.group(1) else ""
        return "<script%s>\n%s\n</script>" % (mod, t.replace("</script", "<\\/script"))

    html = re.sub(r'<link\b[^>]*rel=["\']?stylesheet[^>]*>', css, html, flags=re.I)
    return re.sub(r'<script\b([^>]*?)\bsrc=["\']([^"\']+)["\'][^>]*>\s*</script>', js, html, flags=re.I)


def chrome_bin():
    for c in (cfg("CHROME_PATH"), "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"):
        if c and Path(c).exists():
            return c
    return next(filter(None, map(shutil.which, ("google-chrome", "chromium", "chromium-browser"))), None)


def chrome(args, timeout=90):
    try:
        r = subprocess.run([chrome_bin(), "--headless=new", "--disable-gpu", "--no-first-run", "--hide-scrollbars",
                            "--virtual-time-budget=6000", *args], capture_output=True, text=True, timeout=timeout)
        return r.stdout, r.stderr
    except subprocess.TimeoutExpired:
        return "", "TIMEOUT"


def evaluate(d, out):
    meta = json.loads((d / "_meta.json").read_text(encoding="utf-8"))
    res = {"id": d.name, "kind": meta.get("kind"), "title": meta.get("title") or d.name, "issues": [],
           "notes": (meta.get("notes") or "").strip()[:300]}
    if not (d / "index.html").exists():
        res["issues"].append("no index.html")
        return res, []
    html = bundle(d)
    left = len(re.findall(LEFT, html, flags=re.I))
    if left:
        res["issues"].append("%d unresolved local file reference(s)" % left)
    b = out / (d.name + ".html")
    b.write_text(html, encoding="utf-8")
    if not chrome_bin():
        res["issues"].append("Chrome not found: render check skipped (set CHROME_PATH)")
        return res, [b]
    dom, err = chrome(["--enable-logging=stderr", "--v=0", "--dump-dom", b.as_uri()])
    if err == "TIMEOUT":
        res["issues"].append("render timeout")
    js_err = len(re.findall(r"Uncaught|CONSOLE\(\d+\)\].*(?:Error|error)", err))
    if js_err:
        res["issues"].append("%d JS error(s)" % js_err)
    text = re.sub(r"<script.*?</script>|<style.*?</style>|<[^>]+>", " ", dom, flags=re.S)
    letters = [c for c in text if c.isalpha()]
    if len(letters) < int(cfg("DUET_MIN_LETTERS", "30")):
        res["issues"].append("almost no visible text (blank page?)")
    elif cfg("DUET_EXPECT_CHARS"):  # e.g. [가-힣] to require mostly-Korean UI text
        ratio = len(re.findall(cfg("DUET_EXPECT_CHARS"), "".join(letters))) / len(letters)
        res["expect_ratio"] = round(ratio * 100)
        if ratio < float(cfg("DUET_EXPECT_RATIO", "0.5")):
            res["issues"].append("expected-script ratio %d%%" % res["expect_ratio"])
    png = out / (d.name + ".png")
    chrome(["--window-size=1280,900", "--screenshot=" + str(png), b.as_uri()])
    return res, [p for p in (png, b) if p.exists()]


def run_eval(base):
    """Evaluate artifacts not seen before; print a summary (silent when nothing is new)."""
    arts, out = base / "artifacts", base / "eval"
    out.mkdir(parents=True, exist_ok=True)
    done_f = out / "evaluated.json"
    done = set(json.loads(done_f.read_text())) if done_f.exists() else set()
    new = sorted(p for p in arts.glob("*") if (p / "_meta.json").exists() and p.name not in done) if arts.exists() else []
    lines, media = [], []
    for d in new:
        try:
            r, m = evaluate(d, out)
        except Exception as e:  # one broken artifact must not block the rest
            r, m = {"id": d.name, "kind": "?", "title": d.name, "issues": ["evaluation failed: %s" % e]}, []
        lines.append("%s [%s] %s\n   checks: %s%s" % ("OK " if not r["issues"] else "WARN", r["kind"], r["title"],
                     ", ".join(r["issues"]) or "passed (files, refs, JS errors, text, render)",
                     ("\n   duet notes: " + r["notes"]) if r.get("notes") else ""))
        media += m
        done.add(d.name)
        (out / (d.name + ".json")).write_text(json.dumps(r, ensure_ascii=False, indent=1), encoding="utf-8")
    done_f.write_text(json.dumps(sorted(done)))
    if lines:
        print("Duet results: %d new\n\n%s\n\nartifacts: %s\n%s" % (len(lines), "\n\n".join(lines), arts,
              "\n".join("file: " + str(p) for p in media)))


def main_collect(slack_on=True):
    base = state_dir()
    if slack_on:
        try:
            collect(base / "artifacts")
        except Exception as e:  # a Slack failure must not block evaluating what is already saved
            print("collect failed: %s" % e, file=sys.stderr)
    run_eval(base)


# ---------- selftest (offline: HTTP is faked, Chrome renders local files only) ----------
def selftest():
    results = []

    def check(name, fn):
        try:
            fn()
            results.append(True)
            print("PASS  " + name)
        except Exception as e:
            results.append(False)
            print("FAIL  %s: %r" % (name, e))

    posts, served = [], {}

    def fake_http(url, data=None, headers=None):
        if url.endswith("/chat.postMessage"):
            posts.append(dict(urllib.parse.parse_qsl(data.decode())))
            return b'{"ok": true}'
        if url in served:
            return served[url]
        raise AssertionError("unexpected network call: " + url)

    globals()["http"] = fake_http
    fx = json.loads((HERE / "fixtures" / "slack_history.json").read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory() as t:
        tmp = Path(t)
        ideas = tmp / "ideas"
        ideas.mkdir()
        for n, body in (("2026-12-14-app.md", "Build a loan calculator."), ("2026-12-14-dash-sales.md", "Sales dashboard."),
                        ("2026-12-13-app.md", "old"), ("notes.md", "not an idea")):
            (ideas / n).write_text(body, encoding="utf-8")
        os.environ.update(SLACK_BOT_TOKEN="xoxb-test", DUET_IN_CHANNEL="C01INBOX", DUET_OUT_CHANNEL="C01OUTBOX",
                          DUET_ALLOWED_USERS="U01DUETUSER", DUET_STATE_DIR=str(tmp / "state"), IDEAS_DIR=str(ideas))
        os.environ.pop("DUET_EXPECT_CHARS", None)

        def t_pick():
            names = ["2026-12-14-app.md", "2026-12-14-dash.md", "2026-12-13-app.md", "2026-12-14-../x.md"]
            assert pick(names, "2026-12-14", set()) == ["2026-12-14-app.md", "2026-12-14-dash.md"]
            assert pick(names, "2026-12-14", {"2026-12-14-app.md"}) == ["2026-12-14-dash.md"]
            assert pick(names, "2026-12-15", set()) == []
        check("pick: today only, not yet relayed, unsafe names ignored", t_pick)

        def t_relay_local():
            relay("2026-12-14")
            assert len(posts) == 2, posts
            assert posts[0]["channel"] == "C01INBOX" and posts[0]["text"].startswith("IDEA|2026-12-14-app|app\n")
            assert posts[1]["text"].startswith("IDEA|2026-12-14-dash-sales|dash\n")
            assert "DUET|2026-12-14-app|app|" in posts[0]["text"] and "{id}" not in posts[0]["text"]
            assert posts[0]["text"].endswith("Build a loan calculator.")
            relay("2026-12-14")
            assert len(posts) == 2, "second run must not re-post"
        check("relay (local folder): posts each idea once, template filled", t_relay_local)

        def t_relay_github():
            os.environ.pop("IDEAS_DIR")
            os.environ.update(IDEAS_GITHUB_REPO="someone/ideas", IDEAS_GITHUB_PATH="duet-ideas")
            f = "https://api.github.com/repos/someone/ideas/contents/duet-ideas/2026-12-15-app.md?ref=main"
            served["https://api.github.com/repos/someone/ideas/contents/duet-ideas"] = json.dumps(
                [{"name": "2026-12-15-app.md", "type": "file", "url": f}, {"name": "sub", "type": "dir", "url": "x"}]).encode()
            served[f] = json.dumps({"content": base64.b64encode("Idea from GitHub.".encode()).decode()}).encode()
            relay("2026-12-15")
            assert len(posts) == 3 and posts[2]["text"].endswith("Idea from GitHub."), posts[-1]
        check("relay (GitHub folder): contents API + base64", t_relay_github)

        def t_parse():
            p = parse_msg("DUET|2026-12-14-app|app|Loan\nnote line\n```html\n&lt;h1&gt;Hi &amp; bye&lt;/h1&gt;\n```")
            assert p and p[0] == "2026-12-14-app" and p[2]["index.html"].strip() == "<h1>Hi & bye</h1>" and p[1]["notes"] == "note line", p
            p = parse_msg(next(m["text"] for m in fx["messages"] if "-dash|" in m["text"]))  # real-format: no newline after ```, escaped, connector footer
            assert p and p[2]["index.html"].startswith("<!DOCTYPE html>") and p[2]["index.html"].endswith("</h1>"), p
            assert "Claude" not in p[1]["notes"], p[1]["notes"]
            assert parse_msg("ping") is None and parse_msg("DUET|../etc|app|x") is None
        check("parse: header, no-newline fence, HTML entities, footer, traversal id", t_parse)

        arts = tmp / "state" / "artifacts"
        for m in fx["messages"]:
            for f in m.get("files", []):
                served[f["url_private_download"]] = f["_fixture_body"].encode()
        served["https://slack.com/api/conversations.history"] = json.dumps(fx).encode()

        def t_collect():
            saved = collect(arts)
            assert saved == ["2026-12-14-app", "2026-12-14-dash", "2026-12-14-trav"], saved
            assert sorted(x.name for x in (arts / "2026-12-14-app").iterdir()) == ["_meta.json", "app.js", "index.html"]
            assert sorted(x.name for x in (arts / "2026-12-14-trav").iterdir()) == ["_meta.json", "escape.html"]
            assert not (tmp / "escape.html").exists() and not (tmp / "state" / "escape.html").exists()
            assert not (arts / "2026-12-14-stranger").exists()
            assert collect(arts) == [], "second collect must save nothing"
        check("collect: attachments, allowed authors, traversal + host guard, dedupe", t_collect)

        def t_eval():
            if not chrome_bin():
                raise AssertionError("Chrome not found (set CHROME_PATH)")
            good = arts / "2026-12-14-app"
            r, m = evaluate(good, tmp)
            assert not r["issues"] and len(m) == 2, r
            bad = arts / "bad"
            bad.mkdir()
            (bad / "index.html").write_text('<html><body><h1>X</h1><script src="missing.js"></script><script>undefinedFn()</script></body></html>')
            (bad / "_meta.json").write_text(json.dumps({"kind": "dash", "title": "bad"}))
            r, _ = evaluate(bad, tmp)
            assert any("unresolved" in i for i in r["issues"]) and any("JS error" in i for i in r["issues"]), r
            assert any("text" in i for i in r["issues"]), r
        check("evaluate: clean artifact passes; missing file, JS error, blank page caught", t_eval)

        def t_run_eval():
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                run_eval(tmp / "state")
            assert buf.getvalue().count("file: ") >= 3, buf.getvalue()
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                run_eval(tmp / "state")
            assert buf.getvalue() == "", "second run must be silent"
        check("run_eval: summary once, then silent", t_run_eval)

    ok = sum(results)
    print("PASS %d/%d" % (ok, len(results)) if results and ok == len(results) else "FAIL %d/%d" % (ok, len(results)))
    return 0 if results and ok == len(results) else 1


if __name__ == "__main__":
    a = sys.argv[1:]
    if not a or a[0] not in ("relay", "collect", "selftest"):
        raise SystemExit(__doc__)
    if a[0] == "selftest":
        raise SystemExit(selftest())
    load_env()
    if a[0] == "relay":
        relay(a[a.index("--day") + 1] if "--day" in a else None)
    else:
        main_collect("--no-slack" not in a)
