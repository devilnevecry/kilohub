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
      throw new Error(`Пульт уже запущен (pid ${pid}, файл ${LOCK_FILE}); второй экземпляр не стартует`);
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
  throw new Error(`Не удалось захватить файл блокировки ${LOCK_FILE} (повторите запуск позже)`);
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
      if (size > 2 * 1024 * 1024) { reject(new Error('Тело запроса слишком большое')); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('Некорректный JSON: ' + e.message)); }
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
    source: t.source || 'ui', parentTask: t.parentTask || null, reassignedFrom: t.reassignedFrom || [],
    overlaps: t.overlaps || [], note: t.note || null, pin: !!t.pin, durationMs: t.durationMs || null,
    checkpointStep: t.checkpointStep || 0, checkpointData: t.checkpointData || null,
    retryCount: t.retryCount || 0, retryOf: t.retryOf || null, retryAt: t.retryAt || null,
    mergedAt: t.mergedAt || null, discardedAt: t.discardedAt || null,
    output: truncate(t.output || '', 4000)
  };
}

async function snapshot() {
  const cat = await models.get(false);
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
  const line = 'data: ' + JSON.stringify(event) + '\n\n';
  for (const res of sseClients) {
    try { res.write(line); } catch { sseClients.delete(res); }
  }
}

function sendEvent(type, data) { broadcast({ type, data, at: Date.now() }); }

/*
 * После открытия окна `kilo auth login` следим за mtime auth.json.
 * Пока файл не изменился — сетевых запросов нет. Как только изменился,
 * делаем один probe и снимаем наблюдение.
 */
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
        const r = await auth.check(aid, true);
        authState[aid] = r;
        sendEvent('auth', { [aid]: r });
        if (r.ok) { try { config.syncAgent(aid); } catch {} }
        log.info(`Вход ${aid}: профиль обновлён, статус ${r.ok ? 'ok' : r.needLogin ? 'нужен вход' : 'не проверен'}`);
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
  catch { fail(res, 404, 'Файл не найден: ' + name); return true; }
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
  if (sub === 'agents') {
    const list = AGENT_IDS.map(a => {
      const ag = S.agent(a);
      const st = quota.status(a);
      return {
        account: a, status: ag.status, role: ag.role, model: ag.model, project: ag.project,
        used: st.used, limit: st.limit, remaining: st.remaining, pct: st.pct, limited: st.limited,
        resetAt: st.resetAt, queue: S.queuedTasks().filter(t => t.account === a).length
      };
    });
    return json(res, 200, { ok: true, caller, agents: list });
  }
  if (sub === 'quota') {
    const a = url.searchParams.get('account') || caller;
    if (!AGENT_IDS.includes(a)) return fail(res, 400, 'Неизвестный аккаунт');
    return json(res, 200, { ok: true, account: a, quota: quota.status(a) });
  }
  if (sub === 'delegate') {
    const prompt = String((body && body.prompt) || '').trim();
    if (!prompt) return fail(res, 400, 'Пустой prompt');
    if (prompt.length > 20000) return fail(res, 400, 'Задача слишком длинная (макс. 20 000 символов)');
    // По умолчанию не раздаём задачи аккаунтам без валидного логина
    // (например, account5 в текущей конфигурации).
    const loginOk = (a) => !authState[a] || !(authState[a].needLogin || authState[a].ok === false);
    let accounts = Array.isArray(body.accounts) && body.accounts.length
      ? body.accounts.filter(a => AGENT_IDS.includes(a))
      : AGENT_IDS.filter(a => a !== caller && loginOk(a));
    if (!accounts.length) accounts = AGENT_IDS.filter(a => a !== caller);
    if (!accounts.length) return fail(res, 400, 'Нет доступных аккаунтов для делегирования');
    if (supervisor.stopRequested()) return fail(res, 400, 'Остановлено по флагу STOP');
    const created = [];
    const active = S.agent(caller);
    let parentTaskId = body.parent || null;
    if (!parentTaskId) {
      const af = readJson(path.join(DIRS.active, (caller || '') + '.json'), null);
      parentTaskId = (af && af.taskId) || (active && active.lastTaskId) || null;
    }
    // Дочерняя задача должна работать в том же проекте, что и родительская
    // (оркестратор часто запущен на внешнем проекте, а не в projects/<account>).
    const parentTask = parentTaskId ? S.task(parentTaskId) : null;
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
      return fail(res, 400, `Превышен лимит глубины делегирования: ${newChildDepth} > ${maxDepth}`);
    }
    const existingChildren = parentTaskId ? S.get().tasks.filter(t => t.parentTask === parentTaskId).length : 0;
    if (Number.isFinite(maxCount) && existingChildren >= maxCount) {
      return fail(res, 400, `Превышен лимит числа делегирований: ${existingChildren} >= ${maxCount}`);
    }
    for (const a of accounts) {
      const t = S.addTask({
        title: String(body.title || prompt).slice(0, 80),
        prompt, account: a, role: body.role || 'code', model: body.model || null,
        variant: body.variant || null,
        project: body.project || parentProject || S.agent(a).project,
        worktree: body.worktree !== undefined ? !!body.worktree
          : (parentTask && parentTask.worktree !== undefined ? !!parentTask.worktree : true),
        status: 'queued', source: 'orchestrator', parentTask: parentTaskId, createdBy: caller
      });
      created.push({ id: t.id, account: a, status: t.status });
    }
    log.info(`Оркестратор ${caller || '?'} делегировал ${created.length} задач(и)`);
    scheduler.tick().catch(() => {});
    return json(res, 200, { ok: true, tasks: created, accounts });
  }
  if (sub === 'result' || sub === 'status') {
    const tid = url.searchParams.get('id');
    const t = S.task(tid);
    if (!t) return fail(res, 404, 'Задача не найдена');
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
    if (!t) return fail(res, 404, 'Задача не найдена');
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      const cur = S.task(tid);
      if (!cur) return fail(res, 404, 'Задача исчезла');
      if (['done', 'error', 'cancelled'].includes(cur.status)) {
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
    if (!t) return fail(res, 404, 'Задача не найдена');
    const r = supervisor.cancel(tid, 'отменено оркестратором');
    return json(res, 200, { ok: r.ok, task: publicTask(S.task(tid)) });
  }
  return fail(res, 404, 'Неизвестный hub-метод');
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
      if (!AGENT_IDS.includes(only)) return fail(res, 400, 'Неизвестный аккаунт');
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
      try { tests[a] = await git.testCommit(a); } catch (e) { tests[a] = { ok: false, error: e.message }; }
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
    const r = await mcp.install(body.id);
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
    return fail(res, 404, 'Провайдеры отключены в этой версии');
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
    if (!p) return fail(res, 404, 'Провайдер не найден');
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
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Неизвестный аккаунт');
    return json(res, 200, { ok: true, bindings: providers.getBindings(aid) });
  }
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/providers$/) && method === 'POST') {
    const aid = p.match(/^\/api\/agents\/([a-z0-9]+)\/providers$/)[1];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Неизвестный аккаунт');
    try {
      const id = providers.addBinding(aid, body);
      config.syncAgent(aid, {});
      return json(res, 200, { ok: true, id });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)$/) && (method === 'POST' || method === 'PATCH')) {
    const m = p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)$/);
    const aid = m[1], bid = m[2];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Неизвестный аккаунт');
    try {
      providers.updateBinding(aid, bid, body);
      config.syncAgent(aid, {});
      return json(res, 200, { ok: true });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)$/) && method === 'DELETE') {
    const m = p.match(/^\/api\/agents\/([a-z0-9]+)\/providers\/([a-z0-9-]+)$/);
    const aid = m[1], bid = m[2];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Неизвестный аккаунт');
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
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Неизвестный аккаунт');
    const r = await providers.verifyKey(aid, bid);
    return json(res, 200, r);
  }
  // Resolve provider config for account (used by config sync)
  if (p.match(/^\/api\/agents\/([a-z0-9]+)\/provider-config$/) && method === 'GET') {
    const aid = p.match(/^\/api\/agents\/([a-z0-9]+)\/provider-config$/)[1];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Неизвестный аккаунт');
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
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Неизвестный аккаунт');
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
      const r = await git.testCommit(aid);
      const all = readJson(path.join(DIRS.data, 'git-tests.json'), { at: 0, tests: {} });
      all.tests[aid] = r; all.at = Date.now();
      writeJson(path.join(DIRS.data, 'git-tests.json'), all);
      return json(res, r.ok ? 200 : 500, r);
    }
    if (!action && method === 'DELETE') {
      const num = accountNumber(aid);
      const blocking = (S.get().tasks || []).filter(t =>
        ['queued', 'running'].includes(t.status) && (accountNumber(t.account) || 0) >= num);
      if (blocking.length) return fail(res, 409, 'Есть активные задачи на этом или старших аккаунтах. Отмени/останови их и попробуй снова.');
      if (S.agent(aid) && S.agent(aid).status === 'working') return fail(res, 409, 'Аккаунт сейчас работает');
      let r;
      try { r = profiles.removeProfile(aid, { state: S.get() }); }
      catch (e) { return fail(res, 400, e.message); }
      for (const nid of r.shifted) { try { config.syncAgent(nid); } catch {} }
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
          return fail(res, 400, 'Имя должно занимать одну строку до 48 символов');
        }
        patch.name = body.name.trim();
      }
      for (const k of ['role', 'model', 'variant', 'worktree']) if (k in (body || {})) patch[k] = body[k];
      if ('project' in (body || {})) {
        const dir = path.resolve(String(body.project));
        if (!dir) return fail(res, 400, 'Пустой путь проекта');
        ensureDir(dir);
        patch.project = dir;
      }
      S.updateAgent(aid, patch);
      try { config.syncAgent(aid); } catch (e) { log.warn('config sync ' + aid, e.message); }
      S.saveNow();
      return json(res, 200, { ok: true, agent: { ...S.publicAgent(S.agent(aid)), quota: quota.status(aid) } });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }

  const quotaMatch = p.match(/^\/api\/quota\/([a-z0-9]+)$/);
  if (quotaMatch && method === 'POST') {
    const aid = quotaMatch[1];
    if (!AGENT_IDS.includes(aid)) return fail(res, 404, 'Неизвестный аккаунт');
    const action = body.action;
    let r;
    if (action === 'set-limit') r = await quota.setLimit(aid, body.value);
    else if (action === 'set-reset') r = await quota.setResetHour(aid, body.value);
    else if (action === 'set-offset') r = await quota.setOffset(aid, body.value);
    else if (action === 'adjust') r = await quota.adjust(aid, body.value);
    else if (action === 'calibrate') r = await quota.calibrate(aid, body.value);
    else if (action === 'reset') r = await quota.resetCounter(aid);
    else if (action === 'clear') r = await quota.clearLimit(aid);
    else return fail(res, 400, 'Неизвестное действие квоты');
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
    if (!prompt) return fail(res, 400, 'Введи задачу');
    if (prompt.length > 20000) return fail(res, 400, 'Задача слишком длинная (макс. 20 000 символов)');
    const mode = body.mode || 'copy';
    const project = body.project ? path.resolve(String(body.project)) : null;
    if (project) ensureDir(project);
    if (mode === 'orchestrator') {
      const orch = AGENT_IDS.includes(body.orchestrator) ? body.orchestrator : (scheduler.bestAgent([]) || AGENT_IDS[0]);
      const t = S.addTask({
        title: String(body.title || prompt).slice(0, 80), prompt,
        account: orch, role: 'orchestrator', model: body.model || null, variant: body.variant || null,
        project: project || S.agent(orch).project, worktree: !!body.worktree,
        status: 'queued', source: 'ui-orchestrator', createdBy: 'ui'
      });
      log.info(`Оркестратор ${orch} получил задачу ${t.id}`);
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, tasks: [publicTask(t)] });
    }
    let accounts = Array.isArray(body.accounts) ? body.accounts.filter(a => AGENT_IDS.includes(a)) : [];
    if (!accounts.length) accounts = AGENT_IDS.slice();
    const created = [];
    for (const a of accounts) {
      const t = S.addTask({
        title: String(body.title || prompt).slice(0, 80), prompt,
        account: a, role: body.role || 'code', model: body.model || null, variant: body.variant || null,
        project: project || S.agent(a).project, worktree: body.worktree !== undefined ? !!body.worktree : true,
        status: 'queued', source: 'ui', createdBy: 'ui'
      });
      created.push(publicTask(t));
    }
    log.info(`Создано задач: ${created.length} (${accounts.join(', ')})`);
    scheduler.tick().catch(() => {});
    return json(res, 200, { ok: true, tasks: created });
  }

  // Emergency stop: write data/STOP flag and cancel running/queued tasks.
  if (p === '/api/stop' && method === 'POST') {
    supervisor.requestStop();
    const r = supervisor.cancelAll('Стоп всё');
    return json(res, 200, { ok: true, ...r });
  }
  if (p === '/api/stop' && method === 'DELETE') {
    supervisor.clearStop();
    return json(res, 200, { ok: true, stop: false });
  }
  if (p === '/api/tasks/stop-all' && method === 'POST') {
    const r = supervisor.cancelAll('Стоп всё');
    supervisor.requestStop();
    return json(res, 200, { ok: true, ...r });
  }

  const taskMatch = p.match(/^\/api\/tasks\/([^/]+)(?:\/([a-z-]+))?$/);
  if (taskMatch) {
    const tid = decodeURIComponent(taskMatch[1]);
    const action = taskMatch[2];
    const t = S.task(tid);
    if (!t) return fail(res, 404, 'Задача не найдена');
    if (action === 'cancel' && method === 'POST') {
      const r = supervisor.cancel(tid, 'отменено из панели');
      return json(res, 200, { ok: r.ok, task: publicTask(S.task(tid)) });
    }
    if (action === 'retry' && method === 'POST') {
      if (['queued', 'running'].includes(t.status)) return fail(res, 400, 'Задача ещё не завершена');
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model: t.model,
        variant: t.variant, project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id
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
      S.updateTask(tid, { discardedAt: Date.now(), mergeState: 'discarded' });
      return json(res, 200, r);
    }
    if (action === 'retry-step' && method === 'POST') {
      if (t.status !== 'error') return fail(res, 400, 'Можно повторить только упавшую задачу');
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model: t.model,
        variant: t.variant, project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id,
        checkpointStep: t.checkpointStep || 0, checkpointData: t.checkpointData || null
      });
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, task: publicTask(nt) });
    }
    if (action === 'continue-from' && method === 'POST') {
      if (t.status !== 'error') return fail(res, 400, 'Можно продолжить только упавшую задачу');
      const requested = body && body.step !== undefined ? Number(body.step) : NaN;
      const step = Number.isFinite(requested) ? Math.max(0, requested) : (Number(t.checkpointStep) || 0);
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model: t.model,
        variant: t.variant, project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id,
        checkpointStep: step, checkpointData: t.checkpointData || null
      });
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, task: publicTask(nt) });
    }
    if (action === 'skip-step' && method === 'POST') {
      if (t.status !== 'error') return fail(res, 400, 'Можно пропустить шаг только в упавшей задаче');
      const step = Math.max(0, Number(t.checkpointStep) || 0) + 1;
      S.updateTask(tid, { status: 'skipped', error: 'Шаг пропущен пользователем', endedAt: Date.now() });
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model: t.model,
        variant: t.variant, project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id,
        checkpointStep: step, checkpointData: t.checkpointData || null,
        note: 'шаг ' + step + ' пропущен'
      });
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, task: publicTask(nt) });
    }
    if (action === 'change-model-retry' && method === 'POST') {
      if (t.status !== 'error') return fail(res, 400, 'Можно сменить модель только в упавшей задаче');
      const model = body.model, variant = body.variant;
      if (!model) return fail(res, 400, 'Укажи модель');
      const nt = S.addTask({
        title: t.title, prompt: t.prompt, account: t.account, role: t.role, model, variant,
        project: t.project, worktree: t.worktree, status: 'queued',
        source: t.source, createdBy: 'ui', retryOf: t.id,
        checkpointStep: t.checkpointStep || 0, checkpointData: t.checkpointData || null
      });
      scheduler.tick().catch(() => {});
      return json(res, 200, { ok: true, task: publicTask(nt) });
    }
    if (action === 'stop' && method === 'POST') {
      if (!['running', 'queued'].includes(t.status)) return fail(res, 400, 'Задача не выполняется');
      const r = supervisor.cancel(tid, 'остановлено пользователем');
      return json(res, 200, { ok: r.ok, task: publicTask(S.task(tid)) });
    }
    if (!action && method === 'GET') {
      let details = null;
      if (t.worktreeDir && fs.existsSync(t.worktreeDir)) { try { details = await git.details(t); } catch {} }
      return json(res, 200, { ok: true, task: publicTask(t), git: details, log: supervisor.tail(tid, 60000) });
    }
    return fail(res, 405, 'Метод не поддерживается');
  }

  if (p === '/api/settings' && method === 'POST') {
    const s = S.get().settings;
    for (const k of ['theme', 'taskTimeoutMin', 'autoWorktree', 'uiScale', 'delegateMaxDepth', 'delegateMaxCount']) if (k in (body || {})) s[k] = body[k];
    S.saveNow();
    sendEvent('settings', s);
    return json(res, 200, { ok: true, settings: s });
  }
  if (p === '/api/shutdown' && method === 'POST') {
    json(res, 200, { ok: true });
    setTimeout(() => shutdown('api'), 300);
    return;
  }
  return fail(res, 404, 'Неизвестный метод API: ' + p);
}

async function route(req, res) {
  const started = Date.now();
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1:' + actualPort); }
  catch { return fail(res, 400, 'Некорректный URL'); }
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  if (!isLocalHost(req.headers.host)) return fail(res, 403, 'Разрешены только localhost-запросы');
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return fail(res, 403, 'Чужой Origin');

  if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
    if (serveStatic(req, res, url)) return;
  }
  // health is intentionally public: no secrets, used for readiness and duplicate-instance checks
  if (url.pathname === '/api/health') {
    return json(res, 200, { ok: true, version: VERSION, uptime: Date.now() - STARTED, port: actualPort, pid: process.pid });
  }
  if (url.pathname === '/api/events') {
    if (!authorized(req, url)) return fail(res, 401, 'Нужен токен');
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
  if (!url.pathname.startsWith('/api/')) return fail(res, 404, 'Не найдено');
  if (!authorized(req, url)) return fail(res, 401, 'Нужен токен пульта');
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
    if (!res.headersSent) fail(res, 500, (e && e.message) || 'Внутренняя ошибка');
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
      if (repaired[a] && repaired[a].changed) log.info('Пути kilo.db обновлены для ' + a);
      else if (repaired[a] && repaired[a].error) log.warn('Не удалось проверить kilo.db ' + a + ': ' + repaired[a].error);
    }
  } catch (e) { log.warn('repair kilo.db: ' + e.message); }
  // defaults for new state
  const s = S.get();
  if (!s.settings.port) s.settings.port = Number(process.env.NK_PORT) || 4577;
  S.saveNow();
  auth.checkAll(false).then(r => { authState = r; sendEvent('auth', r); }).catch(() => {});
  models.get(false).then(cat => {
    let changed = false;
    for (const a of AGENT_IDS) {
      const ag = S.agent(a);
      if (!ag.model) {
        const p = models.resolvePreset(cat.models, 'code');
        if (p.available) { ag.model = p.model; ag.variant = p.variant; changed = true; }
      }
    }
    if (changed) S.saveNow();
    config.syncAll({ models: cat });
  }).catch(e => log.warn('bootstrap models: ' + e.message));
  quota.startPolling(4000);
  supervisor.restorePendingRetries();
  scheduler.start();
  setInterval(() => { auth.checkAll(false).then(r => { authState = r; sendEvent('auth', r); }).catch(() => {}); }, 5 * 60 * 1000).unref();
  setInterval(() => { quota.refreshAll(false).catch(() => {}); }, 30000).unref();
  // git identity smoke test once per day
  const gt = readJson(path.join(DIRS.data, 'git-tests.json'), null);
  if (!gt || !gt.at || Date.now() - gt.at > 24 * 3600 * 1000) {
    setTimeout(async () => {
      const tests = {};
      for (const a of AGENT_IDS) {
        try { tests[a] = await git.testCommit(a); } catch (e) { tests[a] = { ok: false, error: e.message }; }
      }
      writeJson(path.join(DIRS.data, 'git-tests.json'), { at: Date.now(), tests });
      sendEvent('git-tests', tests);
    }, 5000);
  }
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
  log.info('Остановка пульта: ' + reason);
  // 1) stop accepting new tasks, then cancel running ones (child trees).
  scheduler.stop();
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
    for (const f of fs.readdirSync(dir)) {
      const info = readJson(path.join(dir, f), null);
      if (info && info.taskId && info.pid) {
        try { supervisor.killTree(Number(info.pid)); } catch {}
      }
    }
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
      console.log(`Пульт уже запущен: http://127.0.0.1:${existing.port}` + (health ? ` (pid ${existing.pid}, v${health.version})` : ` (pid ${existing.pid}, health недоступен)`));
      if (wantOpen) openBrowser('http://127.0.0.1:' + existing.port);
      process.exit(0);
    }
  }
  startBootstrap();
  cleanupOrphans();
  const desired = Number(process.env.NK_PORT) || Number((S.get().settings || {}).port) || 4577;
  const { port } = await listen(desired, 0);
  writeJson(SERVER_FILE, { port, pid: process.pid, url: 'http://127.0.0.1:' + port, startedAt: STARTED, version: VERSION });
  // rewrite hub MCP port if it changed
  try { config.syncAll({ models: await models.get(false) }); } catch {}
  const url = 'http://127.0.0.1:' + port;
  log.info(`Kilohub v${VERSION} слушает ${url}`);
  log.info('Профили: ' + AGENT_IDS.join(', '));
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
  } catch (e) { log.warn('Не удалось открыть браузер: ' + e.message); }
}

if (require.main === module) main().catch(e => {
  releaseInstanceLock();
  console.error('Не удалось запустить Kilohub: ' + e.message);
  try { log.error('start: ' + (e.stack || e.message)); } catch {}
  process.exit(1);
});

module.exports = { snapshot, route, shutdown, ensureToken, TOKEN_FILE };
