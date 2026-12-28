'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { DIRS, HOME_DIR, AGENT_IDS, accountNumber, findKiloBin, profilePaths, ensureDirs, ensureProfile } = require('./paths');
const { ensureDir, readJson, writeJson, truncate, sleep } = require('./util');
const S = require('./state');
const quota = require('./quota');
const auth = require('./auth');
const models = require('./models');
const mcp = require('./mcp');
const git = require('./git');
const terminal = require('./terminal');
const supervisor = require('./supervisor');
const scheduler = require('./scheduler');
const config = require('./config');
const kiloDb = require('./kilo-db');
const providers = require('./providers');
const profiles = require('./profiles');
const doctor = require('./doctor');
const telegram = require('./telegram');
const telegramControl = require('./telegram-control');
const log = require('./log');

const VERSION = require('../package.json').version;
const STARTED = Date.now();
const TOKEN_FILE = path.join(DIRS.data, 'hub.token');
const LOCK_FILE = path.join(DIRS.data, 'server.lock');
const SERVER_FILE = path.join(DIRS.data, 'server.json');
// Conservative CSP for the panel document. Verified against web/index.html
// and web/app.js: no inline <script>/<style>, eval or javascript: URLs
// (script-src 'self' is safe); style="..." attributes are used inline and
// generated via innerHTML, hence style-src 'unsafe-inline'. app.css uses a
// data:image/svg+xml background, hence img-src data:. EventSource/fetch are
// same-origin, hence connect-src 'self'.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const STOP_FILE = path.join(DIRS.data, 'STOP');

let token = '';
let lockFd = null;
let server = null;
let shuttingDown = false;
let actualPort = 0;
let authState = {};
const sseClients = new Set();
const loginWatch = new Map();

function ensureToken() {
  ensureDir(DIRS.data);
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t && t.length >= 32) { token = t; return; }
  } catch {}
  token = crypto.randomBytes(32).toString('hex');
  // Atomic tmp+rename with mode 0o600 on the tmp file (before rename):
  // the token never exists at TOKEN_FILE with wider permissions.
  writeJson(TOKEN_FILE, null, { mode: 0o600, raw: token + '\n' });
}

function readLockPid() {
  try {
    const j = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    const p = Number(j && j.pid);
    return Number.isInteger(p) && p > 0 ? p : 0;
  } catch { return 0; }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}

// Single-instance lock, acquired atomically ('wx') BEFORE startBootstrap().
// server.json/health remains as a second line in main(). A live foreign pid
// aborts startup (NK_FORCE=1 steals the lock, mirroring the server.json
// guard); a dead pid or corrupt file is reclaimed. The corrupt/empty case
// may be a competitor that has just created the file but not written it yet,
// so re-read briefly and only reclaim a stale-looking file.
async function acquireInstanceLock() {
  ensureDir(DIRS.data);
  const force = process.env.NK_FORCE === '1';
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      lockFd = fs.openSync(LOCK_FILE, 'wx', 0o600);
      fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, startedAt: STARTED }) + '\n');
      return;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
    }
    let pid = readLockPid();
    if (!pid) {
      await sleep(100);
      pid = readLockPid();
    }
    if (pid && pid !== process.pid && pidAlive(pid) && !force) {
      throw new Error(`Kilohub is already running (pid ${pid}, file ${LOCK_FILE}); cannot start a second instance`);
    }
    if (!pid && !force) {
      // Still unreadable: don't stomp a just-created lock. Reclaim only
      // once the file stops looking brand-new (or after several retries).
      let fresh = false;
      try { fresh = Date.now() - fs.statSync(LOCK_FILE).mtimeMs < 1000; } catch {}
      if (fresh && attempt < 5) continue;
    }
    try { fs.rmSync(LOCK_FILE, { force: true }); } catch {}
  }
  throw new Error(`Could not acquire lock ${LOCK_FILE} (try again later)`);
}

function releaseInstanceLock() {
  try { if (lockFd !== null) { try { fs.closeSync(lockFd); } catch {} lockFd = null; } } catch {}
  // Unlink only our own lock (a forced second instance may have stolen it).
  try { if (readLockPid() === process.pid) fs.rmSync(LOCK_FILE, { force: true }); } catch {}
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function isLocalHost(host) {
  const h = String(host || '').toLowerCase().split(':')[0];
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

function authorized(req, url) {
  const h = req.headers['x-nk-token'];
  if (h && safeEqual(h, token)) return true;
  const q = url && url.searchParams.get('token');
  if (q && safeEqual(q, token)) return true;
  return false;
}

function json(res, code, body, extra) {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extra || {})
  });
  res.end(data);
}

function fail(res, code, message, extra) { json(res, code, { ok: false, error: message, ...(extra || {}) }); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', d => {
      size += d.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('Request body too large')); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('Invalid JSON: ' + e.message)); }
    });
    req.on('error', reject);
  });
}

function publicTask(t) {
  return {
    id: t.id, title: t.title, prompt: t.prompt, account: t.account, role: t.role,
    model: t.model, variant: t.variant, project: t.project, worktree: !!t.worktree,
    worktreeDir: t.worktreeDir || null, branch: t.branch || null, baseSha: t.baseSha || null,
    status: t.status, createdAt: t.createdAt, startedAt: t.startedAt || null, endedAt: t.endedAt || null,
    pid: t.pid || null,
    exitCode: t.exitCode, error: t.error || null, tool: t.tool || null, toolStatus: t.toolStatus || null,
    steps: t.steps || 0, tokens: t.tokens || 0, sessionID: t.sessionID || null,
    source: t.source || 'ui', accountRemoved:!!t.accountRemoved, formerAccount:t.formerAccount || null, parentTask: t.parentTask || null, reassignedFrom: t.reassignedFrom || [],
    overlaps: t.overlaps || [], note: t.note || null, pin: !!t.pin, durationMs: t.durationMs || null,
    checkpointStep: t.checkpointStep || 0, checkpointData: t.checkpointData || null,
    retryCount: t.retryCount || 0, retryOf: t.retryOf || null, retryAt: t.retryAt || null,
    mergedAt: t.mergedAt || null, discardedAt: t.discardedAt || null,
    output: truncate(t.output || '', 4000)
  };
}

async function snapshot() {
  const cat = models.peek();
  const agents = AGENT_IDS.map(a => {
    const ag = S.agent(a);
    const st = quota.status(a);
    const ti = auth.tokenInfo(a);
    return {
      ...S.publicAgent(ag),
      quota: st,
      auth: { ...(authState[a] || {}), ...ti },
      mcpSelected: mcp.selectedFor(a)
    };
  });
  let kilo = { found: false, version: '', path: '', fake: false, error: null };
  try {
    const b = findKiloBin();
    kilo = { found: true, version: b.version, path: b.script, fake: !!b.fake, error: null };
  } catch (e) { kilo.error = e.message; }
  return {
    ok: true,
    server: {
      version: VERSION, port: actualPort, pid: process.pid, startedAt: STARTED,
      uptime: Date.now() - STARTED, url: 'http://127.0.0.1:' + actualPort,
      kilo, home: HOME_DIR
    },
    settings: S.get().settings,
    features: { providers: providers.enabled() },
    agents,
    tasks: S.tasks().slice(0, 100).map(publicTask),
    queue: S.get().queue.slice(),
    models: { at: cat.at, count: cat.count, freeCount: cat.freeCount, error: cat.error, presets: cat.presets, source: cat.source },
    mcp: { servers: mcp.status(AGENT_IDS[0]).servers, tools: mcp.status(AGENT_IDS[0]).tools },
    auth: authState,
    authProbes: auth.probeMeta(),
    git: { test: readJson(path.join(DIRS.data, 'git-tests.json'), null) },
    serverTime: Date.now()
  };
}

function broadcast(event) {
  if (!sseClients.size) return;
  if (event.type === 'task') event = { ...event, data: publicTask(event.data) };
  const line = 'data: ' + JSON.stringify(event) + '\n\n';
  for (const res of sseClients) {
    // A stalled client can recover from the snapshot on reconnect.
    if (res.writableLength > 1024 * 1024) {
      sseClients.delete(res);
      res.destroy();
      continue;
    }
    try { res.write(line); } catch { sseClients.delete(res); }
  }
}

function sendEvent(type, data) { broadcast({ type, data, at: Date.now() }); }

// After sign-in, probe only when the profile file changes.
function watchLogin(aid) {
  if (loginWatch.has(aid)) return;
  const file = profilePaths(aid).auth;
  const startMtime = (() => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } })();
  let ticks = 0;
  const timer = setInterval(async () => {
    ticks += 1;
    const mtime = (() => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } })();
    if (mtime && mtime !== startMtime) {
      clearInterval(timer);
      loginWatch.delete(aid);
      try {
        const r = await auth.check(aid, false);
        authState[aid] = r;
        sendEvent('auth', { [aid]: r });
        if (!r.needLogin) { try { config.syncAgent(aid); } catch {} }
        log.info(`Sign in ${aid}: profile updated, status ${r.ok ? 'ok' : r.needLogin ? 'sign in required' : 'unverified'}`);
      } catch (e) { log.warn('login watch ' + aid + ': ' + e.message); }
      return;
    }
    if (ticks > 360) { clearInterval(timer); loginWatch.delete(aid); }
  }, 5000);
  if (timer.unref) timer.unref();
  loginWatch.set(aid, timer);
}

function serveStatic(req, res, url) {
  const map = { '/': 'index.html', '/index.html': 'index.html', '/app.css': 'app.css', '/app.js': 'app.js', '/favicon.svg': 'favicon.svg' };
  const name = map[url.pathname];
  if (!name) return false;
  const file = path.join(DIRS.web, name);
  let body;
  try { body = fs.readFileSync(file); }
  catch { fail(res, 404, 'File not found: ' + name); return true; }
  const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' }[path.extname(file)] || 'application/octet-stream';
  if (name === 'index.html') {
    body = body.toString('utf8')
      .replace(/__NK_TOKEN__/g, token)
      .replace(/__NK_VERSION__/g, VERSION);
  }
  const headers = { 'Content-Type': mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (name === 'index.html') headers['Content-Security-Policy'] = CSP;
  res.writeHead(200, headers);
  res.end(body);
  return true;
}

async function handleHub(req, res, url, body) {
  const caller = String(req.headers['x-nk-agent'] || url.searchParams.get('agent') || '').trim();
  const sub = url.pathname.replace('/api/hub/', '');
  if (caller && !AGENT_IDS.includes(caller)) return fail(res, 400, 'Unknown caller account');
  const method = req.method;
  if (['delegate', 'cancel'].includes(sub) ? method !== 'POST' : method !== 'GET') return fail(res, 405, 'Method not allowed');
  const scopedId = req.headers['x-nk-task'];
  const scoped = scopedId && S.task(scopedId);
  if (scopedId && (!scoped || scoped.account !== caller || scoped.status !== 'running')) return fail(res, 403, 'MCP task is no longer active');
  const inScope = (task) => {
    if (!scoped) return true;
    const seen = new Set();
    for (let cur = task; cur && !seen.has(cur.id); cur = S.task(cur.parentTask)) {
      if (cur.id === scoped.id) return true;
      seen.add(cur.id);
    }
    return false;
  };
  if (sub === 'agents') {
    const list = AGENT_IDS.map(a => {
      const ag = S.agent(a);
      const st = quota.status(a);
      return {
        account: a, status: ag.status, role: ag.role, model: ag.model, ...(!scoped || a === caller ? { project: ag.project } : {}),
        used: st.used, limit: st.limit, remaining: st.remaining, pct: st.pct, limited: st.limited,
        resetAt: st.resetAt, queue: S.queuedTasks().filter(t => t.account === a).length
      };
    });
    return json(res, 200, { ok: true, caller, agents: list });
  }
  if (sub === 'quota') {
    const a = url.searchParams.get('account') || caller;
    if (!AGENT_IDS.includes(a)) return fail(res, 400, 'Unknown account');
    return json(res, 200, { ok: true, account: a, quota: quota.status(a) });
  }
  if (sub === 'delegate') {
    const prompt = String((body && body.prompt) || '').trim();
    if (!prompt) return fail(res, 400, 'Empty prompt');
    if (prompt.length > 20000) return fail(res, 400, 'Task too long (max. 20 000 characters)');
    const loginOk = (a) => process.env.NK_FAKE_KILO === '1' || (!authState[a] || !authState[a].needLogin);
    if (!caller) return fail(res, 400, 'Delegation requires a caller account');
    if (body.accounts !== undefined && (!Array.isArray(body.accounts) || !body.accounts.length ||
        body.accounts.some(a => !AGENT_IDS.includes(a) || a === caller))) {
      return fail(res, 400, 'Choose valid other accounts');
    }
    const accounts = [...new Set(body.accounts || AGENT_IDS.filter(a => a !== caller && loginOk(a)))];
    if (!accounts.length) return fail(res, 400, 'No accounts available for delegation');
    if (supervisor.stopRequested()) return fail(res, 400, 'Stopped by flag STOP');
    const created = [];
    let parentTaskId = body.parent || req.headers['x-nk-task'] || null;
    if (!parentTaskId) {
      const af = readJson(path.join(DIRS.active, (caller || '') + '.json'), null);
      parentTaskId = (af && af.taskId) || null;
    }
    const parentTask = parentTaskId ? S.task(parentTaskId) : null;
    if (parentTaskId && !parentTask) return fail(res, 400, 'Unknown parent task');
    if (req.headers['x-nk-task'] && (!parentTask || parentTask.account !== caller || parentTask.status !== 'running' || parentTask.id !== req.headers['x-nk-task'])) {
      return fail(res, 403, 'MCP caller is not the active parent task');
    }
    const parentProject = parentTask && parentTask.project ? parentTask.project : null;
    // Delegation limits: max task-tree depth and max number of children per parent.
    const settings = S.get().settings || {};
    const maxDepth = Number(settings.delegateMaxDepth);
    const maxCount = Number(settings.delegateMaxCount);
    const depthOf = (task) => {
      let d = 0;
      const seen = new Set();
      let cur = task;
      while (cur && cur.parentTask && !seen.has(cur.id)) {
        seen.add(cur.id);
        cur = S.task(cur.parentTask);
        if (cur) d += 1;
      }
      return d;
    };
    const newChildDepth = parentTask ? depthOf(parentTask) + 1 : 0;
    if (Number.isFinite(maxDepth) && newChildDepth > maxDepth) {
      return fail(res, 400, `Delegation depth exceeded: ${newChildDepth} > ${maxDepth}`);
    }
    const existingChildren = parentTaskId ? S.get().tasks.filter(t => t.parentTask === parentTaskId).length : 0;
    if (Number.isFinite(maxCount) && existingChildren + accounts.length > maxCount) {
      return fail(res, 400, `Delegation count exceeded: ${existingChildren + accounts.length} > ${maxCount}`);
    }
    if (parentProject && body.project && path.resolve(body.project) !== path.resolve(parentProject)) {
      return fail(res, 400, 'Delegation must use the parent task project');
    }
    if (parentTask && parentTask.worktree !== false && body.worktree === false && req.headers['x-nk-task']) {
      return fail(res, 400, 'Delegated tasks must retain parent worktree isolation');
    }
    for (const a of accounts) {
      const t = S.addTask({
        title: String(body.title || prompt).slice(0, 80),
        prompt, account: a, role: body.role || 'code', model: body.model || null,
        variant: body.variant || null,
        project: body.project || parentProject || S.agent(a).project,
        worktree: body.worktree !== undefined ? !!body.worktree
          : (parentTask && parentTask.worktree !== undefined ? !!parentTask.worktree : true),
        status: 'queued', source: 'orchestrator', parentTask: parentTaskId, createdBy: caller, pin:true
      });
      created.push({ id: t.id, account: a, status: t.status });
    }
    log.info(`Orchestrator ${caller || '?'} delegated ${created.length} task(s)`);
    scheduler.tick().catch(() => {});
    return json(res, 200, { ok: true, tasks: created, accounts });
  }
  if (sub === 'result' || sub === 'status') {
    const tid = url.searchParams.get('id');
    const t = S.task(tid);
    if (!t) return fail(res, 404, 'Task not found');
    if (!inScope(t)) return fail(res, 403, 'Task outside this orchestration');
    let details = null;
    if (t.worktreeDir && fs.existsSync(t.worktreeDir)) {
      try { details = await git.details(t); } catch {}
    }
    return json(res, 200, {
      ok: true, task: publicTask(t), output: t.output || '',
      log: supervisor.tail(t.id, 30000), git: details
    });
  }
  if (sub === 'wait') {
    const tid = url.searchParams.get('id');
    const timeout = Math.min(300000, Math.max(1000, Number(url.searchParams.get('timeout')) || 120000));
    const t = S.task(tid);
    if (!t) return fail(res, 404, 'Task not found');
    if (!inScope(t)) return fail(res, 403, 'Task outside this orchestration');
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      if (res.destroyed) return;
      const cur = S.task(tid);
      if (!cur) return fail(res, 404, 'Task disappeared');
      if (['done', 'cancelled'].includes(cur.status) || (cur.status === 'error' && !cur.retryAt)) {
        return json(res, 200, { ok: cur.status === 'done', task: publicTask(cur), output: cur.output || '', log: supervisor.tail(tid, 30000) });
      }
      await sleep(1000);
    }
    const cur = S.task(tid);
    return json(res, 200, { ok: false, timeout: true, task: publicTask(cur), output: cur.output || '' });
  }
  if (sub === 'cancel') {
    const tid = (body && body.id) || url.searchParams.get('id');
    const t = S.task(tid);
    if (!t) return fail(res, 404, 'Task not found');
    if (!inScope(t) || (scoped && t.id === scoped.id)) return fail(res, 403, 'Task outside delegation scope');
    const r = supervisor.cancel(tid, 'cancelled by orchestrator');
    return json(res, 200, { ok: r.ok, task: publicTask(S.task(tid)) });
  }
  return fail(res, 404, 'Unknown hub-method');
}

async function handleApi(req, res, url, body) {
  const p = url.pathname;
  const method = req.method;

  if (p === '/api/health') return json(res, 200, { ok: true, version: VERSION, uptime: Date.now() - STARTED, port: actualPort });
  if (p === '/api/state') return json(res, 200, await snapshot());
  if (p === '/api/auth') {
    const force = url.searchParams.get('refresh') === '1';
    const only = url.searchParams.get('agent');
    if (only) {
      if (!AGENT_IDS.includes(only)) return fail(res, 400, 'Unknown account');
      const r = await auth.check(only, force);
      authState[only] = r;
      sendEvent('auth', { [only]: r });
      return json(res, 200, { ok: true, auth: { [only]: r } });
    }
    authState = await auth.checkAll(force);
    sendEvent('auth', authState);
    return json(res, 200, { ok: true, auth: authState });
  }
  if (p === '/api/models') {
    const force = url.searchParams.get('refresh') === '1';
    const cat = await models.get(force);
    return json(res, 200, { ok: true, ...cat });
  }
  if (p === '/api/models/apply' && method === 'POST') {
    const r = models.applyPreset(body.accounts || [], body.role || 'code');
    sendEvent('agents', AGENT_IDS.map(a => S.publicAgent(S.agent(a))));
    return json(res, 200, { ok: true, ...r });
  }
  if (p === '/api/models/set' && method === 'POST') {
    const list = models.setModel(body.accounts || [], body.model, body.variant);
    for (const a of list) { try { config.syncAgent(a); } catch {} }
    return json(res, 200, { ok: true, accounts: list });
  }
  if (p === '/api/doctor' && method === 'GET') {
    return json(res, 200, { ok: true, diagnose: doctor.diagnose() });
  }
  if (p === '/api/repair' && method === 'POST') {
    const r = doctor.repair();
    return json(res, 200, { ok: true, actions: r.actions, diagnose: r.diagnose });
  }
  if (p === '/api/sync' && method === 'POST') {
    const cat = await models.get(false);
    const out = config.syncAll({ models: cat });
    const tests = {};
    for (const a of AGENT_IDS) {
      try { tests[a] = await git.verifyIdentity(a); } catch (e) { tests[a] = { ok: false, error: e.message }; }
    }
    writeJson(path.join(DIRS.data, 'git-tests.json'), { at: Date.now(), tests });
    return json(res, 200, { ok: true, configs: out, git: tests });
  }
  if (p === '/api/mcp' && method === 'GET') {
    const agent = url.searchParams.get('agent') || AGENT_IDS[0];
    return json(res, 200, { ok: true, ...mcp.status(agent), all: AGENT_IDS.map(a => ({ account: a, selected: mcp.selectedFor(a) })) });
  }
  if (p === '/api/mcp/apply' && method === 'POST') {
    const r = mcp.apply(body.ids || [], body.accounts || []);
    return json(res, 200, { ok: true, result: r });
  }
  if (p === '/api/mcp/verify' && method === 'POST') {
    if (body.all) {
      const out = await mcp.verifyAll(body.agent || AGENT_IDS[0]);
      return json(res, 200, { ok: out.every(x => x.ok), results: out });
    }
    const r = await mcp.verify(body.id, body.agent || AGENT_IDS[0]);
    return json(res, 200, { ok: r.ok, result: r });
  }
  if (p === '/api/mcp/install' && method === 'POST') {
    const r = await mcp.install(body.id, body.agent || AGENT_IDS[0]);
    return json(res, 200, r);
  }
  if (p === '/api/mcp/custom' && method === 'POST') {
    const scope = body.accounts && body.accounts.length ? body.accounts : [body.agent || url.searchParams.get('agent') || AGENT_IDS[0]];
    const entry = mcp.addCustom(body, scope);
    return json(res, 200, { ok: true, entry });
  }
  if (p.startsWith('/api/mcp/custom/') && method === 'DELETE') {
    const id = decodeURIComponent(p.slice('/api/mcp/custom/'.length));
    const scope = body.accounts && body.accounts.length ? body.accounts : [body.agent || url.searchParams.get('agent') || AGENT_IDS[0]];
    mcp.removeCustom(id, scope);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/mcp/store' && method === 'GET') {
    const store = require('./mcp-store');
    const search = url.searchParams.get('search') || '';
    const sort = url.searchParams.get('sort') || 'name';
    const refresh = url.searchParams.get('refresh') === '1';
    const limit = parseInt(url.searchParams.get('limit') || '100', 10);
    const out = await store.fetchCatalog({ search, sort, refresh, limit });
    return json(res, 200, { ok: true, ...out, extras: store.extras() });
  }
  if (p === '/api/mcp/store/install' && method === 'POST') {
    const store = require('./mcp-store');
    const server = body.server;
    const accounts = body.accounts || [];
    if (!server) return json(res, 400, { ok: false, error: 'server required' });
    const r = await store.install(server, accounts);
    return json(res, 200, r);
  }

  // --- Providers API ---
  // Feature is disabled in 1.0.0 unless NK_ENABLE_PROVIDERS=1. Close the whole
  // surface so a direct request cannot create a binding or persist a key.
  const isProviderApi = p === '/api/providers' || p.startsWith('/api/providers/')
    || /^\/api\/agents\/[a-z0-9]+\/providers(?:\/|$)/.test(p);
  if (isProviderApi && !providers.enabled()) {
    return fail(res, 404, 'Providers disabled in this version');
  }
  if (p === '/api/providers' && method === 'GET') {
    return json(res, 200, { ok: true, providers: providers.listProviders() });
  }
  if (p === '/api/providers' && method === 'POST') {
    try {
      const id = providers.addProvider(body);
      return json(res, 200, { ok: true, id });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p.match(/^\/api\/providers\/([a-z0-9-]+)$/) && method === 'GET') {
    const id = p.match(/^\/api\/providers\/([a-z0-9-]+)$/)[1];
    const p = providers.getProvider(id);
    if (!p) return fail(res, 404, 'Provider not found');
    return json(res, 200, { ok: true, provider: { ...p, key: null } });
  }
  if (p.match(/^\/api\/providers\/([a-z0-9-]+)$/) && (method === 'POST' || method === 'PATCH')) {
    try {
      providers.updateProvider(p.match(/^\/api\/providers\/([a-z0-9-]+)$/)[1], body);
      return json(res, 200, { ok: true });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p.match(/^\/api\/providers\/([a-z0-9-]+)$/) && method === 'DELETE') {
    providers.deleteProvider(p.match(/^\/api\/providers\/([a-z0-9-]+)$/)[1]);
    return json(res, 200, { ok: true });
  }
  // Account-Provider bindings
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/providers$/) && method === 'GET') {
    const aid = p.match(/^\/api\/agents\/([a-z0-9]+)\/providers$/)[1];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Unknown account');
    return json(res, 200, { ok: true, bindings: providers.getBindings(aid) });
  }
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/providers$/) && method === 'POST') {
    const aid = p.match(/^\/api\/agents\/([a-z0-9]+)\/providers$/)[1];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Unknown account');
    try {
      const id = providers.addBinding(aid, body);
      config.syncAgent(aid, {});
      return json(res, 200, { ok: true, id });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)$/) && (method === 'POST' || method === 'PATCH')) {
    const m = p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)$/);
    const aid = m[1], bid = m[2];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Unknown account');
    try {
      providers.updateBinding(aid, bid, body);
      config.syncAgent(aid, {});
      return json(res, 200, { ok: true });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)$/) && method === 'DELETE') {
    const m = p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)$/);
    const aid = m[1], bid = m[2];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Unknown account');
    providers.deleteBinding(aid, bid);
    config.syncAgent(aid, {});
    return json(res, 200, { ok: true });
  }
  if (p === '/api/providers/migrate' && method === 'POST') {
    try { return json(res, 200, providers.migrateFromKiloHub()); }
    catch (e) { return fail(res, 500, e.message); }
  }
  // Key verification
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)\/verify$/) && method === 'POST') {
    const m = p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)\/verify$/);
    const aid = m[1], bid = m[2];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Unknown account');
    const r = await providers.verifyKey(aid, bid);
    return json(res, 200, r);
  }
  // Resolve provider config for account (used by config sync)
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/provider-config$/) && method === 'GET') {
    const aid = p.match(/^\/api\/agents\/([a-z0-9]+)\/provider-config$/)[1];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Unknown account');
    const config = providers.getProviderConfigForAccount(aid);
    // Never expose the decrypted key through the API.
    const safe = config ? {
      provider: config.provider,
      binding: config.binding,
      model: config.model,
      baseUrl: config.baseUrl,
      keySet: !!(config.apiKey),
      fallbackCount: providers.getAllProviderConfigsForAccount(aid).length
    } : null;
    return json(res, 200, { ok: true, config: safe });
  }

  const agentMatch = p.match(/^\/api\/agents\/([a-z0-9]+)(?:\/([a-z-]+))?$/);
  if (agentMatch) {
    const aid = agentMatch[1];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Unknown account');
    const action = agentMatch[2];
    if (action === 'tui' && method === 'POST') {
      const r = terminal.open(aid, body || {});
      return json(res, r.ok ? 200 : 500, r);
    }
    if (action === 'login' && method === 'POST') {
      const r = terminal.openLogin(aid);
      if (r.ok) watchLogin(aid);
      return json(res, r.ok ? 200 : 500, r);
    }
    if (action === 'test-git' && method === 'POST') {
      const r = await git.verifyIdentity(aid);
      const all = readJson(path.join(DIRS.data, 'git-tests.json'), { at: 0, tests: {} });
      all.tests[aid] = r; all.at = Date.now();
      writeJson(path.join(DIRS.data, 'git-tests.json'), all);
      return json(res, r.ok ? 200 : 500, r);
    }
    if (!action && method === 'DELETE') {
      const num = accountNumber(aid);
      const blocking = (S.get().tasks || []).filter(t =>
        (['queued', 'running'].includes(t.status) || t.retryAt) && (accountNumber(t.account) || 0) >= num);
      if (blocking.length) return fail(res, 409, 'This account or a later account has active tasks. Stop them first.');
      if (S.agent(aid) && S.agent(aid).status === 'working') return fail(res, 409, 'Account busy');
      if (Array.from(loginWatch.keys()).some(a => accountNumber(a) >= num)) return fail(res,409,'Finish account sign-in before removing profiles');
      let r;
      try { r = profiles.removeProfile(aid, { state: S.get() }); }
      catch (e) { return fail(res, 400, e.message); }
      for (const nid of r.shifted) { try { config.syncAgent(nid); } catch {} }
      auth.cache.clear(); authState = {};
      telegram.invalidateRouting();
      // Never rewrite the real user's PATH shims from the fake-kilo harness.
      if (!(process.env.NK_FAKE_KILO === '1' && !process.env.NK_CLI_TARGET)) {
        try { require('../bin/install-cli').installCli({ quiet: true, count: r.count }); } catch {}
      }
      S.saveNow();
      sendEvent('agents', AGENT_IDS.map(a => S.agent(a) ? S.publicAgent(S.agent(a)) : null).filter(Boolean));
      return json(res, 200, { ok: true, ...r });
    }
    if (method === 'POST' || method === 'PATCH') {
      const patch = {};
      if (body?.name !== undefined) {
        if (typeof body.name !== 'string' || body.name.length > 48 || /[\r\n\t]/.test(body.name)) {
          return fail(res, 400, 'Name must be one line, up to 48 characters');
        }
        patch.name = body.name.trim();
      }
      for (const k of ['role', 'model', 'variant', 'worktree']) if (k in (body || {})) patch[k] = body[k];
      if ('project' in (body || {})) {
        const dir = path.resolve(String(body.project));
        if (!dir) return fail(res, 400, 'Empty project path');
        ensureDir(dir);
        patch.project = dir;
      }
      S.updateAgent(aid, patch);
      try { config.syncAgent(aid); } catch (e) { log.warn('config sync ' + aid, e.message); }
      S.saveNow();
      return json(res, 200, { ok: true, agent: { ...S.publicAgent(S.agent(aid)), quota: quota.status(aid) } });
    }
    return fail(res, 405, 'Method not allowed');
  }

  const quotaMatch = p.match(/^\/api\/quota\/([a-z0-9]+)$/);
  if (quotaMatch && method === 'POST') {
    const aid = quotaMatch[1];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Unknown account');
    const action = body.action;
    let r;
    if (action === 'set-limit') r = await quota.setLimit(aid, body.value);
    else if (action === 'set-reset') r = await quota.setResetHour(aid, body.value);
    else if (action === 'set-offset') r = await quota.setOffset(aid, body.value);
    else if (action === 'adjust') r = await quota.adjust(aid, body.value);
    else if (action === 'calibrate') r = await quota.calibrate(aid, body.value);
    else if (action === 'reset') r = await quota.resetCounter(aid);
    else if (action === 'clear') r = await quota.clearLimit(aid);
    else return fail(res, 400, 'Unknown quota action');
    S.saveNow();
    return json(res, 200, { ok: true, quota: r });
  }

  // --- Telegram API ---
  if (p === '/api/telegram' && method === 'GET') {
    return json(res, 200, { ok: true, config: telegram.getConfig() });
  }
  if (p === '/api/telegram' && method === 'POST') {
    try {
      const r = telegram.updateConfig(body);
      return json(res, 200, { ok: true, config: r });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p === '/api/telegram/pair/start' && method === 'POST') {
    try { return json(res,200,{ok:true,...telegramControl.startPairing()}); }
    catch(e) { return fail(res,400,e.message); }
  }
  if (p === '/api/telegram/pair/find' && method === 'POST') {
    try { return json(res,200,{ok:true,...(await telegramControl.findPairing())}); }
    catch(e) { return fail(res,400,e.message); }
  }
  if (p === '/api/telegram/test' && method === 'POST') {
    telegram.testTelegram(body && body.account).then(r => json(res, 200, r)).catch(e => fail(res, 500, e.message));
    return;
  }
  if (p === '/api/telegram/test-all' && method === 'POST') {
    telegram.testAllTelegram().then(r => json(res, 200, r)).catch(e => fail(res, 500, e.message));
    return;
  }
  if (p === '/api/telegram/import' && method === 'POST') {
    try { return json(res, 200, telegram.importFromKiloHub()); }
    catch (e) { return fail(res, 500, e.message); }
  }

  if (p === '/api/tasks' && method === 'POST') {
    const prompt = String(body.prompt || '').trim();
    if (!prompt) return fail(res, 400, 'Enter a task');
    if (prompt.length > 20000) return fail(res, 400, 'Task too long (max. 20 000 characters)');
    const mode = body.mode || 'copy';
    if (mode === 'orchestrator' && AGENT_IDS.length < 2) return fail(res, 400, 'Orchestration requires at least two profiles');
    if (mode === 'orchestrator' && body.orchestrator && !AGENT_IDS.includes(body.orchestrator)) return fail(res, 400, 'Unknown orchestrator');
    const project = body.project ? path.resolve(String(body.project)) : null;
    if (project) ensureDir(project);
    if (mode === 'orchestrator') {
      const orch = AGENT_IDS.includes(body.orchestrator) ? body.orchestrator : (scheduler.bestAgent([]) || AGENT_IDS[0]);
      const t = S.addTask({
        title: String(body.title || prompt).slice(0, 80), prompt,
        account: orch, role: 'orchestrator', model: body.model || null, variant: body.variant || null,
        project: project || S.agent(orch).project, worktree: body.worktree !== undefined ? !!body.worktree : true,
        status: 'queued', source: 'ui-orchestrator', createdBy: 'ui', pin:body.allowReassign !== true
      });
      log.info(`Orchestrator ${orch} received a task ${t.id}`);
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, tasks: [publicTask(t)] });
    }
    if (body.accounts !== undefined && (!Array.isArray(body.accounts) || !body.accounts.length || body.accounts.some(a => !AGENT_IDS.includes(a)))) return fail(res, 400, 'Choose valid accounts');
    const accounts = [...new Set(body.accounts || AGENT_IDS)];
    const created = [];
    for (const a of accounts) {
      const t = S.addTask({
        title: String(body.title || prompt).slice(0, 80), prompt,
        account: a, role: body.role || 'code', model: body.model || null, variant: body.variant || null,
        project: project || S.agent(a).project, worktree: body.worktree !== undefined ? !!body.worktree : true,
        status: 'queued', source: 'ui', createdBy: 'ui', pin:body.allowReassign !== true
      });
      created.push(publicTask(t));
    }
    log.info(`Tasks created: ${created.length} (${accounts.join(', ')})`);
    scheduler.tick().catch(() => {});
    return json(res, 200, { ok: true, tasks: created });
  }

  // Emergency stop: write data/STOP flag and cancel running/queued tasks.
  if (p === '/api/stop' && method === 'POST') {
    supervisor.requestStop();
    const r = supervisor.cancelAll('Stop all');
    return json(res, 200, { ok: true, ...r });
  }
  if (p === '/api/stop' && method === 'DELETE') {
    supervisor.clearStop();
    return json(res, 200, { ok: true, stop: false });
  }
  if (p === '/api/tasks/stop-all' && method === 'POST') {
    const r = supervisor.cancelAll('Stop all');
    return json(res, 200, { ok: true, ...r });
  }

  const taskMatch = p.match(/^\/api\/tasks\/([^/]+)(?:\/([a-z-]+))?$/);
  if (taskMatch) {
    const tid = decodeURIComponent(taskMatch[1]);
    const action = taskMatch[2];
    const t = S.task(tid);
    if (!t) return fail(res, 404, 'Task not found');
    if (['merge', 'rebase', 'discard'].includes(action) && method === 'POST' &&
        (['queued', 'running'].includes(t.status) || t.discardedAt)) {
      return fail(res, 409, 'Worktree is active or already removed');
    }
    if (action === 'cancel' && method === 'POST') {
      const r = supervisor.cancel(tid, 'cancelled from dashboard');
      return json(res, 200, { ok: r.ok, task: publicTask(S.task(tid)) });
    }
    if (t.accountRemoved && ['retry','continue-from','retry-step','skip-step','change-model-retry'].includes(action) && method === 'POST') return fail(res,409,'This task belongs to a removed profile. Create a new task using an active profile.');
    if (action === 'retry' && method === 'POST') {
      if (['queued', 'running'].includes(t.status)) return fail(res, 400, 'Task still in progress');
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model: t.model,
        variant: t.variant, project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id, pin:t.pin !== false
      });
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, task: publicTask(nt) });
    }
    if (action === 'diff' && method === 'GET') {
      const d = await git.details(t);
      const overlap = await git.overlaps(t.project, d.files, t.id);
      return json(res, 200, { ok: true, ...d, overlaps: overlap });
    }
    if (action === 'log' && method === 'GET') {
      return json(res, 200, { ok: true, log: supervisor.tail(tid, 120000), task: publicTask(t) });
    }
    if (action === 'merge' && method === 'POST') {
      const r = await git.merge(t, body || {});
      if (r.ok) S.updateTask(tid, { mergedAt: Date.now(), mergeState: 'merged' });
      else S.updateTask(tid, { mergeState: 'conflict', mergeError: r.error });
      return json(res, r.ok ? 200 : 409, r);
    }
    if (action === 'rebase' && method === 'POST') {
      const r = await git.rebase(t);
      return json(res, r.ok ? 200 : 409, r);
    }
    if (action === 'discard' && method === 'POST') {
      const r = await git.discard(t);
      if (!r.ok) return json(res, 409, r);
      S.updateTask(tid, { discardedAt: Date.now(), mergeState: 'discarded' });
      return json(res, 200, r);
    }
    if (action === 'retry-step' && method === 'POST') {
      if (t.status !== 'error') return fail(res, 400, 'Only failed tasks can be retried');
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model: t.model,
        variant: t.variant, project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id, pin:t.pin !== false,
        checkpointStep: t.checkpointStep || 0, checkpointData: t.checkpointData || null
      });
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, task: publicTask(nt) });
    }
    if (action === 'continue-from' && method === 'POST') {
      if (t.status !== 'error') return fail(res, 400, 'Only failed tasks can resume');
      const requested = body && body.step !== undefined ? Number(body.step) : NaN;
      const step = Number.isFinite(requested) ? Math.max(0, requested) : (Number(t.checkpointStep) || 0);
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model: t.model,
        variant: t.variant, project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id, pin:t.pin !== false,
        checkpointStep: step, checkpointData: t.checkpointData || null
      });
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, task: publicTask(nt) });
    }
    if (action === 'skip-step' && method === 'POST') {
      if (t.status !== 'error') return fail(res, 400, 'Only failed tasks can skip steps');
      const step = Math.max(0, Number(t.checkpointStep) || 0) + 1;
      S.updateTask(tid, { status: 'skipped', error: 'Step skipped by user', endedAt: Date.now() });
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model: t.model,
        variant: t.variant, project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id, pin:t.pin !== false,
        checkpointStep: step, checkpointData: t.checkpointData || null,
        note: 'step ' + step + ' skipped'
      });
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, task: publicTask(nt) });
    }
    if (action === 'change-model-retry' && method === 'POST') {
      if (t.status !== 'error') return fail(res, 400, 'Only failed tasks can switch models');
      const model = body.model, variant = body.variant;
      if (!model) return fail(res, 400, 'Specify a model');
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model, variant,
        project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id, pin:t.pin !== false,
        checkpointStep: t.checkpointStep || 0, checkpointData: t.checkpointData || null
      });
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, task: publicTask(nt) });
    }
    if (action === 'stop' && method === 'POST') {
      if (!['running', 'queued'].includes(t.status)) return fail(res, 400, 'Task is not running');
      const r = supervisor.cancel(tid, 'stopped by user');
      return json(res, 200, { ok: r.ok, task: publicTask(S.task(tid)) });
    }
    if (!action && method === 'GET') {
      let details = null;
      if (t.worktreeDir && fs.existsSync(t.worktreeDir)) { try { details = await git.details(t); } catch {} }
      return json(res, 200, { ok: true, task: publicTask(t), git: details, log: supervisor.tail(tid, 60000) });
    }
    return fail(res, 405, 'Method not allowed');
  }

  if (p === '/api/settings' && method === 'POST') {
    const s = S.get().settings;
    const patch = {};
    const bounds = { taskTimeoutMin:[1,600], uiScale:[.5,2], delegateMaxDepth:[1,5], delegateMaxCount:[1,9] };
    for (const [k,[min,max]] of Object.entries(bounds)) if (Object.hasOwn(body,k)) {
      const n = Number(body[k]);
      if (!Number.isFinite(n) || n < min || n > max || (k !== 'uiScale' && !Number.isInteger(n))) return fail(res,400,'Invalid ' + k);
      patch[k] = n;
    }
    if (Object.hasOwn(body,'autoWorktree')) {
      if (typeof body.autoWorktree !== 'boolean') return fail(res,400,'Invalid autoWorktree');
      patch.autoWorktree = body.autoWorktree;
    }
    if (Object.hasOwn(body,'theme')) {
      if (!['light','dark'].includes(body.theme)) return fail(res,400,'Invalid theme');
      patch.theme = body.theme;
    }
    Object.assign(s,patch);
    S.saveNow();
    sendEvent('settings', s);
    return json(res, 200, { ok: true, settings: s });
  }
  if (p === '/api/shutdown' && method === 'POST') {
    json(res, 200, { ok: true });
    setTimeout(() => shutdown('api'), 300);
    return;
  }
  return fail(res, 404, 'Unknown method API: ' + p);
}

async function route(req, res) {
  const started = Date.now();
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1:' + actualPort); }
  catch { return fail(res, 400, 'Invalid URL'); }
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  if (!isLocalHost(req.headers.host)) return fail(res, 403, 'Only allowed localhost-requests');
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return fail(res, 403, 'Untrusted Origin');

  if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
    if (serveStatic(req, res, url)) return;
  }
  // health is intentionally public: no secrets, used for readiness and duplicate-instance checks
  if (url.pathname === '/api/health') {
    return json(res, 200, { ok: true, version: VERSION, uptime: Date.now() - STARTED, port: actualPort, pid: process.pid });
  }
  if (url.pathname === '/api/events') {
    if (!authorized(req, url)) return fail(res, 401, 'Token required');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 3000\n\n');
    sseClients.add(res);
    try { res.write('data: ' + JSON.stringify({ type: 'hello', data: { port: actualPort, version: VERSION }, at: Date.now() }) + '\n\n'); } catch {}
    snapshot().then(s => { try { res.write('data: ' + JSON.stringify({ type: 'snapshot', data: s, at: Date.now() }) + '\n\n'); } catch {} }).catch(() => {});
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
    if (ping.unref) ping.unref();
    req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
    return;
  }
  if (!url.pathname.startsWith('/api/')) return fail(res, 404, 'Not found');
  if (!authorized(req, url)) return fail(res, 401, 'Hub token required');
  let body = {};
  if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') {
    try { body = await readBody(req); }
    catch (e) { return fail(res, 400, e.message); }
  }
  try {
    if (url.pathname.startsWith('/api/hub/')) return await handleHub(req, res, url, body);
    await handleApi(req, res, url, body);
  } catch (e) {
    log.error('API ' + url.pathname + ': ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
    if (!res.headersSent) fail(res, 500, (e && e.message) || 'Internal error');
  } finally {
    if (process.env.NK_DEBUG === '1') log.debug(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`);
  }
}

function startBootstrap() {
  ensureToken();
  S.load();
  ensureDirs();
  S.bus.on('event', ev => broadcast(ev));
  for (const a of AGENT_IDS) ensureProfile(a);
  // Repair stale Kilo project paths after moving profiles between OSes.
  try {
    const repaired = kiloDb.repairProfiles(AGENT_IDS, { busyTimeout: 500 });
    for (const a of AGENT_IDS) {
      if (repaired[a] && repaired[a].changed) log.info('Paths kilo.db updated for ' + a);
      else if (repaired[a] && repaired[a].error) log.warn('Could not verify kilo.db ' + a + ': ' + repaired[a].error);
    }
  } catch (e) { log.warn('repair kilo.db: ' + e.message); }
  // defaults for new state
  const s = S.get();
  if (!s.settings.port) s.settings.port = Number(process.env.NK_PORT) || 4577;
  S.saveNow();
  auth.checkAll(false).then(r => { authState = r; sendEvent('auth', r); }).catch(() => {});
  quota.startPolling(15000);
  supervisor.restorePendingRetries();
  setInterval(() => { auth.checkAll(false).then(r => { authState = r; sendEvent('auth', r); }).catch(() => {}); }, 5 * 60 * 1000).unref();


}

function listen(port, attempt) {
  return new Promise((resolve, reject) => {
    const s = http.createServer(route);
    s.on('error', err => {
      if (err.code === 'EADDRINUSE' && attempt < 20) {
        resolve(listen(port + 1, attempt + 1));
      } else reject(err);
    });
    s.listen(port, '127.0.0.1', () => {
      server = s;
      actualPort = s.address().port;
      resolve({ port: actualPort });
    });
  });
}

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('Stopping Kilohub: ' + reason);
  // 1) stop accepting new tasks, then cancel running ones (child trees).
  scheduler.stop();
  telegramControl.stop();
  supervisor.killAll();
  for (const t of loginWatch.values()) clearInterval(t);
  loginWatch.clear();
  for (const res of sseClients) { try { res.end(); } catch {} }
  sseClients.clear();
  S.flush();
  // 2) close runtime artefacts: pid file, token, stop flag and instance lock.
  // Logs in data/logs/ are intentionally preserved across restarts.
  try { fs.rmSync(SERVER_FILE, { force: true }); } catch {}
  try { fs.rmSync(TOKEN_FILE, { force: true }); } catch {}
  try { fs.rmSync(STOP_FILE, { force: true }); } catch {}
  releaseInstanceLock();
  if (server) {
    await new Promise((resolve) => {
      const hard = setTimeout(() => resolve('timeout'), 5000);
      server.close(() => { clearTimeout(hard); resolve('closed'); });
      // Close idle keep-alive sockets immediately; SSE clients were ended above.
      try { if (server.closeIdleConnections) server.closeIdleConnections(); } catch {}
      // Anything still around (slow clients, half-open sockets) is dropped just
      // after the response has flushed. The 5s timer stays as a last resort.
      const force = setTimeout(() => {
        try { if (server.closeAllConnections) server.closeAllConnections(); } catch {}
      }, 100);
      if (force.unref) force.unref();
    });
  }
  // Graceful shutdown budget is 5s (the close promise resolves first on close,
  // otherwise the hard timer fires) — then the process exits.
  process.exit(0);
}

function cleanupOrphans() {
  // Leftovers of a crashed previous run: stale server.json with a dead pid and
  // orphaned task children (POSIX reparents them to init, Windows keeps them).
  try {
    const existing = readJson(SERVER_FILE, null);
    if (existing && existing.port && existing.pid) {
      let alive = false;
      try { process.kill(Number(existing.pid), 0); alive = true; } catch {}
      if (!alive) { try { fs.rmSync(SERVER_FILE, { force: true }); } catch {} }
    }
    const dir = path.join(DIRS.data, 'active');
    const proc = require('./proc');
    for (const account of AGENT_IDS) {
      const file=path.join(dir,account+'.json');
      const info=readJson(file,null), pid=Number(info && info.pid);
      if (!info || !proc.pidAlive(pid)) {
        S.updateAgent(account,{orphanPid:null},true);
        fs.rmSync(file,{force:true});
        continue;
      }
      const identity=proc.processIdentity(pid);
      if (info.identity && identity===info.identity) {
        supervisor.killTree(pid);
        S.updateAgent(account,{orphanPid:null},true);
        fs.rmSync(file,{force:true});
      } else if (info.identity && identity && identity!==info.identity) {
        // PID re-used by an unrelated process. Never kill it.
        S.updateAgent(account,{orphanPid:null},true);
        fs.rmSync(file,{force:true});
      } else {
        S.updateAgent(account,{orphanPid:pid,status:'error',lastError:'Unverified previous process; inspect PID before restarting'},true);
        log.warn('Unverified previous process on '+account+' (pid '+pid+'); account paused to avoid concurrent work');
      }
    }
    S.saveNow();
  } catch { /* best effort */ }
}

async function main() {
  const args = process.argv.slice(2);
  const wantOpen = args.includes('--open') || process.env.NK_OPEN === '1';
  // Atomic single-instance lock FIRST: two simultaneous launches must not
  // both pass the (non-atomic) server.json check below into startBootstrap().
  await acquireInstanceLock();
  // Duplicate-instance guard (second line): never start schedulers or write state for a second process.
  const existing = readJson(SERVER_FILE, null);
  if (existing && existing.port && existing.pid !== process.pid && process.env.NK_FORCE !== '1') {
    let alive = false;
    try { process.kill(Number(existing.pid), 0); alive = true; } catch {}
    let health = null;
    if (alive) {
      try {
        const r = await fetch('http://127.0.0.1:' + existing.port + '/api/health', { signal: AbortSignal.timeout(5000) });
        if (r.ok) health = await r.json();
      } catch {}
    }
    // A live pid wins even if /api/health is slow: never start a second server.
    if (alive) {
      console.log(`Kilohub is already running: http://127.0.0.1:${existing.port}` + (health ? ` (pid ${existing.pid}, v${health.version})` : ` (pid ${existing.pid}, health unavailable)`));
      if (wantOpen) openBrowser('http://127.0.0.1:' + existing.port);
      process.exit(0);
    }
  }
  startBootstrap();
  cleanupOrphans();
  const desired = Number(process.env.NK_PORT) || Number((S.get().settings || {}).port) || 4577;
  const { port } = await listen(desired, 0);
  writeJson(SERVER_FILE, { port, pid: process.pid, url: 'http://127.0.0.1:' + port, startedAt: STARTED, version: VERSION });
  // Write the actual port before dispatching queued tasks. Model discovery can finish later.
  config.syncAll({});
  scheduler.start();
  telegramControl.start();
  models.get(false).then(cat => {
    let changed = false;
    for (const a of AGENT_IDS) {
      const ag = S.agent(a);
      if (!ag.model) {
        const p = models.resolvePreset(cat.models, 'free');
        if (p.available) { ag.model = p.model; ag.variant = p.variant; changed = true; }
      }
    }
    if (changed) S.saveNow();
    config.syncAll({ models: cat });
    sendEvent('models',cat);
  }).catch(e => log.warn('bootstrap models: ' + e.message));
  const url = 'http://127.0.0.1:' + port;
  log.info(`Kilohub v${VERSION} listening on ${url}`);
  log.info('Profiles: ' + AGENT_IDS.join(', '));
  console.log('\n  Kilohub  ' + url + '\n');
  if (wantOpen) openBrowser(url);
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  if (process.platform === 'win32') process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  process.on('uncaughtException', e => { log.error('uncaught: ' + (e && e.stack || e)); });
  process.on('unhandledRejection', e => { log.error('unhandled: ' + (e && e.stack || e)); });
}

function openBrowser(url) {
  try {
    let cmd, args;
    if (process.platform === 'win32') {
      cmd = process.env.ComSpec || 'cmd.exe';
      args = ['/c', 'start', '""', url];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const c = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    c.unref();
  } catch (e) { log.warn('Could not open browser: ' + e.message); }
}

if (require.main === module) main().catch(e => {
  releaseInstanceLock();
  console.error('Could not start Kilohub: ' + e.message);
  try { log.error('start: ' + (e.stack || e.message)); } catch {}
  process.exit(1);
});

module.exports = { snapshot, route, shutdown, ensureToken, TOKEN_FILE };
