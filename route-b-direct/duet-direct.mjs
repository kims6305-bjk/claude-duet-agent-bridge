#!/usr/bin/env node
// duet-direct: send a prompt to ONE private Claude Duet channel and return the finished answer.
// One account, one channel, one request at a time. Node built-ins only. Unofficial UI automation: see README.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const HOME = process.env.DUET_DIRECT_HOME || path.join(os.homedir(), '.duet-direct');
const F = n => path.join(HOME, n);
const CHROME = process.env.DUET_DIRECT_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DEFAULTS = { channel_url: '', daily_limit: 20, channel_warn: 40, timeout_s: 600, port: 8797 };
const STABLE_MS = 3000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const J = JSON.stringify;

function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.chmodSync(HOME, 0o700);
  if (!fs.existsSync(F('key'))) fs.writeFileSync(F('key'), crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  if (!fs.existsSync(F('config.json'))) fs.writeFileSync(F('config.json'), J(DEFAULTS, null, 2), { mode: 0o600 });
}
const readConfig = () => ({ ...DEFAULTS, ...JSON.parse(fs.readFileSync(F('config.json'), 'utf8')) });
const readKey = () => fs.readFileSync(F('key'), 'utf8').trim();
function readSelectors() {
  if (!fs.existsSync(F('selectors.json'))) throw new Error('selectors.json missing: run calibrate first (or copy selectors.example.json)');
  return JSON.parse(fs.readFileSync(F('selectors.json'), 'utf8'));
}

// ---------- journal ----------
// ponytail: reads the whole journal per request; switch to an in-memory index at tens of thousands of lines.
function journal() {
  if (!fs.existsSync(F('journal.jsonl'))) return [];
  return fs.readFileSync(F('journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
}
const append = e => fs.appendFileSync(F('journal.jsonl'), J({ ...e, ts: new Date().toISOString() }) + '\n', { mode: 0o600 });
function lastByKey() { const m = new Map(); for (const e of journal()) m.set(e.key, e); return m; }
const localDay = ts => { const d = new Date(ts); return new Date(d - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 10); };
function counts() {
  const today = localDay(new Date().toISOString()), sent = journal().filter(e => e.state === 'sent');
  // ponytail: channel total = every 'sent' in the journal. Moving to a new channel? Archive journal.jsonl.
  return { today: sent.filter(e => localDay(e.ts) === today).length, total: sent.length };
}
function recoverJournal() { // on restart: sent -> uncertain, queued (never sent) -> failed
  for (const e of lastByKey().values()) {
    if (e.state === 'sent') append({ id: e.id, key: e.key, state: 'uncertain', prompt_sha256: e.prompt_sha256 });
    if (e.state === 'queued') append({ id: e.id, key: e.key, state: 'failed', prompt_sha256: e.prompt_sha256 });
  }
}

// ---------- Chrome / CDP ----------
async function launchChrome(headed) {
  const prof = F('profile');
  fs.mkdirSync(prof, { recursive: true, mode: 0o700 });
  fs.rmSync(path.join(prof, 'DevToolsActivePort'), { force: true });
  const proc = spawn(CHROME, [`--user-data-dir=${prof}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--no-first-run', '--no-default-browser-check',
    // Cloudflare blocks headless Chrome on claude.ai, so serve opens a real window and minimizes it. No stealth,
    // no UA spoofing. Only background throttling is disabled so a hidden window keeps running. Only selftest is headless.
    ...(process.env.DUET_DIRECT_HEADLESS ? ['--headless=new'] : headed ? [] : ['--window-size=1200,900',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']),
    'about:blank'], { stdio: 'ignore' });
  let port;
  for (let i = 0; i < 150 && !port; i++) {
    await sleep(100);
    try { port = fs.readFileSync(path.join(prof, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); } catch {}
  }
  if (!port) { proc.kill(); throw new Error('Chrome did not open a debugging port (is another Chrome using the same profile?)'); }
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let n = 0; const pend = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (!m.id || !pend.has(m.id)) return;
    const p = pend.get(m.id); pend.delete(m.id);
    m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
  };
  const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++n; pend.set(id, { res, rej }); ws.send(J({ id, method, params, sessionId }));
  });
  const { targetInfos } = await cdp('Target.getTargets');
  const page = targetInfos.find(t => t.type === 'page');
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  const s = (m, p) => cdp(m, p, sessionId);
  const ev = async expr => {
    const r = await s('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return { proc, s, ev, close: () => { try { ws.close(); } catch {} proc.kill(); } };
}

const err = (type, msg) => Object.assign(new Error(msg || type), { type });

// The Cloudflare check does not finish in a minimized window: on failure un-minimize once, retry, minimize again.
const setWin = async (b, windowState) => { const { windowId } = await b.s('Browser.getWindowForTarget'); await b.s('Browser.setWindowBounds', { windowId, bounds: { windowState } }); };
async function openChannel(b, url, sel) {
  if (await tryOpen(b, url, sel)) return true;
  if (!b.hide) return false;
  await setWin(b, 'normal');
  try { return await tryOpen(b, url, sel); } finally { await setWin(b, 'minimized'); }
}

async function tryOpen(b, url, sel) {
  await b.s('Page.navigate', { url });
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    const r = await b.ev(`(()=>location.pathname.includes('/login')?'login':(document.readyState==='complete'&&document.querySelector(${J(sel.input)}))?'ok':'')()`).catch(() => '');
    if (r === 'login') break;
    if (r === 'ok') return true;
    await sleep(300);
  }
  return false;
}

// Browser steps 1-7 (SPEC.md). onSent marks the journal 'sent' right before the click.
async function runJob(b, prompt, onSent, state) {
  const cfg = readConfig(), sel = readSelectors();
  if (!(await openChannel(b, cfg.channel_url, sel))) { state.loggedIn = false; throw err('login_required', 'login required'); }
  state.loggedIn = true;
  const draft = await b.ev(`(e=>(e.value??e.innerText??'').trim())(document.querySelector(${J(sel.input)}))`);
  if (draft) throw err('draft_present', 'the input box already has a draft: not sending');
  const countB = `document.querySelectorAll(${J(sel.bubble)}).length`;
  let before = await b.ev(countB); // older messages may load late: wait until the count is stable for 1.5 s
  for (let i = 0; i < 20; i++) { await sleep(500); const n2 = await b.ev(countB); if (n2 === before && i >= 2) break; before = n2; }
  await b.ev(`document.querySelector(${J(sel.input)}).focus()`);
  await b.s('Input.insertText', { text: prompt });
  onSent();
  await b.ev(`document.querySelector(${J(sel.send)}).click()`);
  const deadline = Date.now() + cfg.timeout_s * 1000;
  let last = null, since = 0;
  while (Date.now() < deadline) {
    await sleep(500);
    // generating = a matching element that is visible AND has text (Duet keeps an empty sr-only status box around).
    // answer = every bubble added after the send, joined (Duet splits one answer over several bubbles).
    const r = await b.ev(`(()=>{const bs=[...document.querySelectorAll(${J(sel.bubble)})];
      const gen=[...document.querySelectorAll(${J(sel.generating)})].some(g=>g.getClientRects().length>0&&g.textContent.trim());
      return {n:bs.length,gen,t:bs.slice(${before}).map(e=>e.innerText.trim()).join('\\n\\n')}})()`);
    if (r.n > before && !r.gen && r.t.trim()) {
      if (r.t !== last) { last = r.t; since = Date.now(); }
      else if (Date.now() - since >= STABLE_MS) return r.t.trim();
    } else last = null;
  }
  throw err('uncertain', `no finished answer within ${cfg.timeout_s}s`);
}

// ---------- serve ----------
async function serve(headed) {
  ensureHome();
  const cfg = readConfig();
  if (!cfg.channel_url) throw new Error(`set channel_url in ${F('config.json')}`);
  readSelectors();
  recoverJournal();
  const key = readKey();
  const b = await launchChrome(headed);
  if (!headed && !process.env.DUET_DIRECT_HEADLESS) { b.hide = true; await setWin(b, 'minimized'); } // macOS pulls off-screen windows back, so minimize instead
  const state = { loggedIn: await openChannel(b, cfg.channel_url, readSelectors()).catch(() => false), busy: false };
  let lock = Promise.resolve();

  const handle = async (prompt, ikey) => {
    const cfg = readConfig(), last = lastByKey().get(ikey), c = counts();
    const hdr = c.total > cfg.channel_warn ? { 'X-Duet-Channel-Notice': 'new-channel-recommended' } : {};
    const ok = (id, answer) => [200, { id: 'chatcmpl-' + id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'duet-direct',
      choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }], usage: null }, hdr];
    const bad = (code, type, message, extra = {}) => [code, { error: { type, message, ...extra } }, hdr];
    if (last?.state === 'done') return ok(last.id, last.answer);
    if (last && last.state !== 'failed') return bad(409, 'duplicate', `same key is ${last.state}: not sending again`, { state: last.state });
    if (fs.existsSync(F('PAUSE'))) return bad(503, 'paused', 'PAUSE file present: sending refused');
    if (c.today >= cfg.daily_limit) return bad(429, 'daily_limit', `daily limit of ${cfg.daily_limit} reached`);
    const id = crypto.randomUUID(), base = { id, key: ikey, prompt_sha256: sha(prompt) };
    append({ ...base, state: 'queued' });
    let sent = false;
    state.busy = true;
    try {
      const answer = await runJob(b, prompt, () => { sent = true; append({ ...base, state: 'sent' }); }, state);
      append({ ...base, state: 'done', answer });
      return ok(id, answer);
    } catch (e) {
      if (sent) { append({ ...base, state: 'uncertain' }); return bad(504, 'uncertain', e.message, { state: 'uncertain' }); }
      append({ ...base, state: 'failed' });
      return bad(e.type === 'draft_present' ? 409 : e.type === 'login_required' ? 503 : 500, e.type || 'error', e.message, { state: 'failed' });
    } finally { state.busy = false; }
  };

  const server = http.createServer(async (req, res) => {
    const reply = (code, obj, hdr = {}) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...hdr }); res.end(J(obj)); };
    const bad = (code, type, message) => reply(code, { error: { type, message } });
    try {
      if (req.method === 'GET' && req.url === '/health') return reply(200, { ok: true, logged_in: state.loggedIn, busy: state.busy });
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return bad(404, 'not_found', 'not found');
      const got = Buffer.from(req.headers.authorization || ''), want = Buffer.from('Bearer ' + key);
      if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return bad(401, 'unauthorized', 'missing or wrong key');
      let raw = '';
      for await (const ch of req) { raw += ch; if (raw.length > 1e6) return bad(413, 'too_large', 'body too large'); }
      let body; try { body = JSON.parse(raw); } catch { return bad(400, 'bad_json', 'not JSON'); }
      if (body.stream) return bad(400, 'unsupported', 'stream=true is not supported');
      if (body.tools || body.functions || body.tool_choice) return bad(400, 'unsupported', 'tools are not supported');
      const msg = Array.isArray(body.messages) ? body.messages.filter(m => m.role === 'user').at(-1) : null;
      if (!msg) return bad(400, 'bad_request', 'no user message');
      let prompt = msg.content;
      if (Array.isArray(prompt)) {
        if (prompt.some(p => p.type !== 'text')) return bad(400, 'unsupported', 'text only (no images)');
        prompt = prompt.map(p => p.text).join('\n');
      }
      if (typeof prompt !== 'string' || !prompt.trim()) return bad(400, 'bad_request', 'empty prompt');
      const ikey = req.headers['idempotency-key'] || sha(prompt);
      const run = lock.then(() => handle(prompt, ikey)); // one at a time
      lock = run.catch(() => {});
      reply(...(await run));
    } catch (e) { bad(500, 'error', String(e.message || e)); }
  });
  server.requestTimeout = 0;
  server.listen(cfg.port, '127.0.0.1', () => console.log(`duet-direct serve 127.0.0.1:${cfg.port} (logged_in=${state.loggedIn})`));
  const stop = () => { server.close(); b.proc.once('exit', () => process.exit(0)); b.close(); setTimeout(() => process.exit(0), 3000); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

// ---------- ask / status / login / calibrate ----------
function ask(prompt) {
  ensureHome();
  const cfg = readConfig(), data = J({ model: 'duet-direct', messages: [{ role: 'user', content: prompt }] });
  // node:http, not fetch: fetch gives up waiting for headers after 300 s and an answer may take 600 s.
  const req = http.request({ host: '127.0.0.1', port: cfg.port, path: '/v1/chat/completions', method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + readKey(), 'content-length': Buffer.byteLength(data) } }, res => {
    let raw = ''; res.setEncoding('utf8');
    res.on('data', c => raw += c);
    res.on('end', () => {
      if (res.headers['x-duet-channel-notice']) console.error('[duet-direct] new channel recommended');
      let j; try { j = JSON.parse(raw); } catch { j = { error: { type: 'not_duet_direct', message: `the server on port ${cfg.port} is not duet-direct` } }; }
      if (res.statusCode === 200) return console.log(j.choices[0].message.content);
      console.error(`[duet-direct] ${res.statusCode} ${j.error?.type ?? 'not_duet_direct'}: ${j.error?.message ?? raw.slice(0, 200)}`); process.exitCode = 1;
    });
  });
  req.on('error', e => { console.error('[duet-direct] cannot reach the server:', e.message); process.exitCode = 1; });
  req.end(data);
}

async function status() {
  ensureHome();
  const cfg = readConfig(), c = counts();
  let h = null; try { h = await (await fetch(`http://127.0.0.1:${cfg.port}/health`)).json(); if (!('busy' in h)) h = null; } catch {} // another program on the port counts as 'not running'
  console.log(`server: ${h ? 'running' : 'not running'}`);
  console.log(`logged in: ${h ? (h.logged_in ? 'yes' : 'no') : 'unknown (server not running)'}${h?.busy ? ' / busy' : ''}`);
  console.log(`today: ${c.today}/${cfg.daily_limit}`);
  console.log(`sent in this channel: ${c.total}${c.total > cfg.channel_warn ? ' (new channel recommended)' : ''}`);
  console.log(`paused: ${fs.existsSync(F('PAUSE')) ? 'yes (PAUSE file)' : 'no'}`);
}

function setChannel(url) {
  const cfg = readConfig();
  if (url) { cfg.channel_url = url; fs.writeFileSync(F('config.json'), J(cfg, null, 2), { mode: 0o600 }); }
  if (!cfg.channel_url) throw new Error('no channel URL: login <channel URL>');
  return cfg.channel_url;
}

function login(url) {
  ensureHome();
  const u = setChannel(url);
  fs.mkdirSync(F('profile'), { recursive: true, mode: 0o700 });
  spawn(CHROME, [`--user-data-dir=${F('profile')}`, '--no-first-run', '--no-default-browser-check', u], { stdio: 'ignore', detached: true }).unref();
  console.log('Log in yourself in the Chrome window, then close it. Next: calibrate');
}

async function calibrate(url) {
  ensureHome();
  const u = setChannel(url);
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const b = await launchChrome(true);
  try {
    await b.s('Page.navigate', { url: u });
    await rl.question('When the channel is open and shows at least one earlier answer, press Enter… ');
    const SEL = `const sel=e=>{if(e.id)return '#'+CSS.escape(e.id);for(const a of ['data-testid','aria-label'])if(e.getAttribute(a))return e.tagName.toLowerCase()+'['+a+'='+JSON.stringify(e.getAttribute(a))+']';
      return e.tagName.toLowerCase()+[...e.classList].slice(0,2).map(c=>'.'+CSS.escape(c)).join('')};`;
    const scan = () => b.ev(`(()=>{${SEL}
      const vis=e=>e.getClientRects().length>0;
      const inputs=[...document.querySelectorAll('[contenteditable=true],textarea')].filter(vis).map(sel);
      const buttons=[...document.querySelectorAll('button')].filter(vis).map(sel);
      const g={};for(const e of document.querySelectorAll('[data-testid],[class*=message],[class*=response],[class*=assistant]')){const s=sel(e);(g[s]??=[]).push(e)}
      const bubbles=Object.entries(g).map(([s,es])=>({s,n:es.length,t:es.at(-1).innerText.slice(0,60).replace(/\\s+/g,' ')})).filter(x=>x.t).slice(0,25);
      return {inputs:[...new Set(inputs)],buttons:[...new Set(buttons)],bubbles}})()`);
    const a = await scan();
    console.log('\n[input candidates]'); a.inputs.forEach(s => console.log('  ' + s));
    console.log('[button candidates]'); a.buttons.forEach(s => console.log('  ' + s));
    console.log('[bubble candidates] (count / last text)'); a.bubbles.forEach(x => console.log(`  ${x.s}  ×${x.n}  "${x.t}"`));
    await rl.question('\nSend a short message yourself in the browser and press Enter WHILE the answer is being generated… ');
    const g = await scan();
    console.log('[buttons that appeared while generating = "generating" candidates]'); g.buttons.filter(s => !a.buttons.includes(s)).forEach(s => console.log('  ' + s));
    const out = {};
    for (const [k, label, def] of [['input', 'input box', a.inputs[0]], ['send', 'send button', ''], ['generating', 'generating indicator', ''], ['bubble', 'answer bubble', '']]) {
      for (;;) {
        const v = (await rl.question(`${label} selector${def ? ` [${def}]` : ''}: `)).trim() || def;
        if (!v) continue;
        const n = await b.ev(`document.querySelectorAll(${J(v)}).length`).catch(() => -1);
        console.log(`  -> ${n} match(es) now`);
        if (n >= 0) { out[k] = v; break; }
      }
    }
    fs.writeFileSync(F('selectors.json'), J(out, null, 2), { mode: 0o600 });
    console.log(`saved: ${F('selectors.json')}`);
  } finally { rl.close(); b.close(); }
}

// ---------- selftest ----------
async function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-selftest-'));
  const env = { ...process.env, DUET_DIRECT_HOME: tmp, DUET_DIRECT_HEADLESS: '1' };
  const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  let mode = 'normal'; const sends = [];
  const page = () => `<!doctype html><meta charset=utf-8><title>fake duet</title>
<div id=log><div class=bubble>old answer</div></div><div id=gen style="display:none">generating…</div>
<div id=input contenteditable=true>${mode === 'draft' ? 'old draft' : ''}</div><button id=send>Send</button>
<script>const MODE=${J(mode)},$=id=>document.getElementById(id);
$('send').onclick=()=>{const t=$('input').innerText.trim();if(!t)return;$('input').innerText='';fetch('/sent',{method:'POST',body:t});
 const u=document.createElement('div');u.className='user';u.textContent=t;$('log').append(u);$('gen').style.display='block';
 setTimeout(()=>{const b=document.createElement('div');b.className='bubble';$('log').append(b);const full='ECHO: '+t;let i=0;
  const iv=setInterval(()=>{if(MODE==='forever'){b.textContent+='.';return}b.textContent=full.slice(0,++i);
   if(i>=full.length){clearInterval(iv);$('gen').style.display='none'}},40)},800)};</script>`;
  const fake = http.createServer(async (req, res) => {
    if (req.url === '/sent') { let t = ''; for await (const c of req) t += c; sends.push(t); return res.end('ok'); }
    if (req.url === '/chat' && mode === 'login') { res.writeHead(302, { location: '/login' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/login' ? '<h1>Log in</h1>' : page());
  });
  const fakePort = await freePort(); await new Promise(r => fake.listen(fakePort, '127.0.0.1', r));
  const port = await freePort();
  const cfg = { ...DEFAULTS, channel_url: `http://127.0.0.1:${fakePort}/chat`, port, timeout_s: 30 };
  const setCfg = o => { Object.assign(cfg, o); fs.writeFileSync(path.join(tmp, 'config.json'), J(cfg)); };
  setCfg({});
  fs.writeFileSync(path.join(tmp, 'selectors.json'), J({ input: '#input', send: '#send', generating: '#gen', bubble: '.bubble' }));

  let child;
  const start = async () => {
    child = spawn(process.execPath, [process.argv[1], 'serve'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
    for (let i = 0; i < 100; i++) { await sleep(200); try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return; } catch {} }
    throw new Error('serve did not start');
  };
  const stop = () => new Promise(r => { if (!child || child.exitCode !== null) return r(); child.once('exit', r); child.kill('SIGTERM'); });
  const lastState = k => journal2().filter(e => e.key === k).at(-1)?.state;
  const journal2 = () => { try { return fs.readFileSync(path.join(tmp, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  let key;
  const post = async (content, ikey, opts = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST',
      headers: { 'content-type': 'application/json', ...(opts.auth === null ? {} : { authorization: 'Bearer ' + (opts.auth ?? key) }), ...(ikey ? { 'idempotency-key': ikey } : {}) },
      body: J({ model: 'x', messages: [{ role: 'user', content }], ...(opts.body || {}) }) });
    return { status: r.status, headers: r.headers, j: await r.json() };
  };
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push(true); console.log(`PASS  ${name}`); }
    catch (e) { results.push(false); console.log(`FAIL  ${name} — ${e.message}`); }
  };
  const assert = (c, m) => { if (!c) throw new Error(m); };

  try {
    await start();
    key = fs.readFileSync(path.join(tmp, 'key'), 'utf8').trim();
    await check('key file 0600, state dir 0700', () => {
      assert((fs.statSync(path.join(tmp, 'key')).mode & 0o777) === 0o600, 'key mode');
      assert((fs.statSync(tmp).mode & 0o777) === 0o700, 'dir mode');
    });
    await check('GET /health without auth', async () => {
      const h = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert(h.ok === true && h.logged_in === true && h.busy === false, J(h));
    });
    await check('401: missing/wrong key', async () => {
      const a = await post('x', 'k401', { auth: null }), b = await post('x', 'k401', { auth: 'wrong' });
      assert(a.status === 401 && b.status === 401, `${a.status}/${b.status}`);
      assert(sends.length === 0, 'sent despite 401');
    });
    await check('400: stream=true, image', async () => {
      const a = await post('x', 'k400', { body: { stream: true } });
      const b = await post([{ type: 'image_url', image_url: { url: 'x' } }], 'k400b');
      assert(a.status === 400 && b.status === 400, `${a.status}/${b.status}`);
    });
    await check('send -> collect answer', async () => {
      const r = await post('hello duet', 'K1');
      assert(r.status === 200, `status ${r.status} ${J(r.j)}`);
      assert(r.j.choices[0].message.content === 'ECHO: hello duet', `answer "${r.j.choices[0].message.content}"`);
      assert(r.j.model === 'duet-direct' && r.j.usage === null, 'model/usage');
      assert(sends.length === 1 && lastState('K1') === 'done', `sends=${sends.length} state=${lastState('K1')}`);
    });
    await check('same key again -> stored answer, no resend', async () => {
      const r = await post('hello duet', 'K1');
      assert(r.status === 200 && r.j.choices[0].message.content === 'ECHO: hello duet', `status ${r.status}`);
      await sleep(1500);
      assert(sends.length === 1, `resent sends=${sends.length}`);
    });
    await check('no Idempotency-Key -> prompt sha256 is the key', async () => {
      await post('hello duet', null);
      assert(lastState(sha('hello duet')) === 'done', 'no journal entry for sha key');
      const n = sends.length, r = await post('hello duet', null);
      assert(r.status === 200 && sends.length === n, 'same prompt resent');
    });
    await check('draft in input -> refuse (draft_present)', async () => {
      mode = 'draft'; const n = sends.length;
      const r = await post('should not send', 'K2');
      assert(r.status === 409 && r.j.error.type === 'draft_present', `${r.status} ${J(r.j)}`);
      assert(sends.length === n && lastState('K2') === 'failed', `sends=${sends.length} state=${lastState('K2')}`);
    });
    await check('login page -> login_required, nothing sent', async () => {
      mode = 'login'; const n = sends.length;
      const r = await post('login test', 'KL');
      assert(r.j.error?.type === 'login_required' && sends.length === n, `${r.status} ${J(r.j)}`);
      const h = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      assert(h.logged_in === false, 'health logged_in');
    });
    await check('timeout -> uncertain; same key 409, no resend', async () => {
      mode = 'forever'; setCfg({ timeout_s: 4 }); const n = sends.length;
      const r = await post('never ends', 'K3');
      assert(r.status === 504 && r.j.error.state === 'uncertain' && lastState('K3') === 'uncertain', `${r.status} ${J(r.j)}`);
      assert(sends.length === n + 1, 'not sent');
      const r2 = await post('never ends', 'K3');
      assert(r2.status === 409 && r2.j.error.state === 'uncertain' && sends.length === n + 1, `${r2.status} sends=${sends.length}`);
    });
    await check('failed (before send) can be retried', async () => {
      mode = 'normal'; setCfg({ timeout_s: 30 });
      const r = await post('should not send', 'K2');
      assert(r.status === 200 && r.j.choices[0].message.content === 'ECHO: should not send', `${r.status} ${J(r.j)}`);
    });
    await check('PAUSE → 503', async () => {
      fs.writeFileSync(path.join(tmp, 'PAUSE'), ''); const n = sends.length;
      const r = await post('paused', 'KP');
      fs.rmSync(path.join(tmp, 'PAUSE'));
      assert(r.status === 503 && sends.length === n, `${r.status}`);
    });
    await check('daily limit -> 429', async () => {
      const today = journal2().filter(e => e.state === 'sent').length;
      setCfg({ daily_limit: today }); const n = sends.length;
      const r = await post('over limit', 'KD');
      setCfg({ daily_limit: 20 });
      assert(r.status === 429 && sends.length === n, `${r.status} (today=${today})`);
    });
    await check('channel total over limit -> new-channel header', async () => {
      setCfg({ channel_warn: 1 });
      const r = await post('hello duet', 'K1');
      setCfg({ channel_warn: 40 });
      assert(r.headers.get('x-duet-channel-notice') === 'new-channel-recommended', 'no header');
    });
    await check('restart: sent -> uncertain, no resend', async () => {
      mode = 'forever'; setCfg({ timeout_s: 120 }); const n = sends.length;
      post('restart me', 'K4').catch(() => {});
      for (let i = 0; i < 50 && sends.length === n; i++) await sleep(200);
      assert(sends.length === n + 1, 'not sent');
      await stop();
      assert(lastState('K4') === 'sent', `right after stop: ${lastState('K4')}`);
      mode = 'normal'; await start();
      assert(lastState('K4') === 'uncertain', `after restart: ${lastState('K4')}`);
      const r = await post('restart me', 'K4');
      assert(r.status === 409 && r.j.error.state === 'uncertain' && sends.length === n + 1, `${r.status} sends=${sends.length}`);
    });
  } catch (e) { results.push(false); console.log('FAIL  setup —', e.message); }
  finally { await stop(); fake.close(); fs.rmSync(tmp, { recursive: true, force: true }); }

  const pass = results.filter(Boolean).length;
  console.log(results.length && pass === results.length ? `PASS ${pass}/${results.length}` : `FAIL ${pass}/${results.length}`);
  process.exit(results.length && pass === results.length ? 0 : 1);
}

// ---------- main ----------
const [cmd, ...args] = process.argv.slice(2);
const main = {
  login: () => login(args[0]),
  calibrate: () => calibrate(args[0]),
  serve: () => serve(args.includes('--headed')),
  ask: () => args.length ? ask(args.join(' ')) : (console.error('usage: ask "<prompt>"'), process.exit(2)),
  status, selftest,
}[cmd];
if (!main) { console.error('usage: node duet-direct.mjs login [URL] | calibrate [URL] | serve [--headed] | ask "<prompt>" | status | selftest'); process.exit(2); }
Promise.resolve(main()).catch(e => { console.error('[duet-direct]', e.message); process.exit(1); });
