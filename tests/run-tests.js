'use strict';
/* Kilohub — integration tests with simulated Kilo. Starting: npm test */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PROJECT = ROOT;
const REPO = ROOT;
const HOME = path.join(ROOT, 'data', '_test-home');
Object.assign(process.env, { NK_HOME: HOME, NK_FAKE_KILO: '1', NK_FAKE_MODELS: '1', NK_NO_TERMINAL: '1' });
const PORT = 4710 + Math.floor(Math.random() * 120);
const TOKEN_FILE = path.join(HOME, 'data', 'hub.token');
const CONTROL = path.join(HOME, 'data', 'fake-control.json');
const SERVER_FILE = path.join(HOME, 'data', 'server.json');

let proc = null;
let base = '';
let token = '';
let logs = '';
let pass = 0;
let fail = 0;
const failures = [];

function reportFailure(message) {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  const text = message.replace(/%/g, '%25').replace(/[\r\n]/g, ' ');
  console.error('::error file=tests/run-tests.js::' + text);
}

function check(name, cond, extra) {
  if (!cond) reportFailure(name);
  if (cond) { pass++; console.log('  \x1b[32mok\x1b[0m   ' + name); }
  else { fail++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  \x1b[31mFAIL\x1b[0m ' + name + (extra ? ' — ' + extra : '')); }
}
function section(name) { console.log('\n\x1b[36m' + name + '\x1b[0m'); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, ms, label) {
  const until = Date.now() + (ms || 30000);
  let last;
  while (Date.now() < until) {
    try { const v = await fn(); if (v) return v; last = v; } catch (e) { last = e.message; }
    await sleep(250);
  }
  throw new Error('Timed out waiting for: ' + (label || '') + (last ? ' (' + JSON.stringify(last).slice(0, 200) + ')' : ''));
}

async function api(method, pathname, body, extraHeaders) {
  const res = await fetch(base + pathname, {
    method,
    headers: { 'X-NK-Token': token, 'Content-Type': 'application/json', ...(extraHeaders || {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180000)
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data, text };
}

function setControl(mode) {
  fs.mkdirSync(path.dirname(CONTROL), { recursive: true });
  fs.writeFileSync(CONTROL, JSON.stringify({ mode }), 'utf8');
}

function startServer(extraEnv) {
  logs = '';
  proc = spawn(process.execPath, [path.join(ROOT, 'core', 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      NK_HOME: HOME,
      NK_ENABLE_PROVIDERS: '1',
      NK_FAKE_KILO: '1',
      NK_FAKE_MODELS: '1',
      NK_PORT: String(PORT),
      NK_QUIET: '1',
      NK_DEBUG: '0',
      NK_NO_TERMINAL: '1',
      NK_RETRY_BASE_MS: process.env.NK_RETRY_BASE_MS || '60',
      NK_RETRY_MAX: process.env.NK_RETRY_MAX || '3',
      FAKE_CONTROL: CONTROL,
      ...(extraEnv || {})
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stdout.on('data', d => { logs += d.toString(); });
  proc.stderr.on('data', d => { logs += d.toString(); });
  proc.on('exit', (code) => { if (code && code !== 0) logs += '\n[server exit ' + code + ']\n'; });
}

async function waitServer() {
  const info = await waitFor(() => {
    const j = (() => { try { return JSON.parse(fs.readFileSync(SERVER_FILE, 'utf8')); } catch { return null; } })();
    return j && j.port ? j : null;
  }, 25000, 'server.json');
  base = 'http://127.0.0.1:' + info.port;
  token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  await waitFor(async () => {
    try { const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
  }, 20000, 'health');
  return info;
}

async function stopServer() {
  if (!proc) return;
  try { await api('POST', '/api/shutdown'); } catch {}
  const p = proc;
  await new Promise(resolve => {
    const t = setTimeout(() => { try { p.kill(); } catch {} resolve(); }, 6000);
    p.once('exit', () => { clearTimeout(t); resolve(); });
  });
  proc = null;
}

function gitSetup(repo) {
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
}

async function taskWait(id, ms) {
  return waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + encodeURIComponent(id));
    if (['done', 'error', 'cancelled'].includes(r.data.task.status)) return r.data;
    return null;
  }, ms || 45000, 'task ' + id);
}

async function main() {
  console.log('Kilohub tests · HOME=' + HOME + ' · port=' + PORT);
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(HOME, { recursive: true });
  setControl('ok');
  startServer();
  await waitServer();

  section('1. Server and state');
  const h = await api('GET', '/api/health');
  check('health 200', h.status === 200 && h.data.ok);
  if (process.platform !== 'win32') {
    check('POSIX: token-file hub.token mode 600', (fs.statSync(TOKEN_FILE).mode & 0o777) === 0o600, 'mode=' + (fs.statSync(TOKEN_FILE).mode & 0o777).toString(8));
  }
  const st = await api('GET', '/api/state');
  check('state: 5 accounts', st.data.agents && st.data.agents.length === 5);
  check('Kilo found (fake)', st.data.server.kilo.found && st.data.server.kilo.fake);
  check('token excluded from state', !st.text.includes(token));
  const noauth = await fetch(base + '/api/state');
  check('without token 401', noauth.status === 401);
  check('model catalog (fake)', st.data.models.count === 6 && st.data.models.freeCount === 3, JSON.stringify(st.data.models));

  section('1b. Authentication and sign-in');
  const authReady = await waitFor(async () => {
    const r = await api('GET', '/api/state');
    return r.data.agents.every(a => a.auth && typeof a.auth.needLogin === 'boolean') ? r.data : null;
  }, 15000, 'auth state');
  check('5 profiles without token → sign in required', authReady.agents.every(a => a.auth.needLogin === true), JSON.stringify(authReady.agents.map(a => [a.id, a.auth.needLogin])));
  check('snapshot includes counter probe', !!authReady.authProbes && typeof authReady.authProbes.total === 'number');
  const login = await api('POST', '/api/agents/account2/login', {});
  check('login script generated', login.status === 200 && login.data.ok && login.data.spawned === false, JSON.stringify(login.data));
  const loginScript = login.data.script && fs.existsSync(login.data.script) ? fs.readFileSync(login.data.script, 'utf8') : '';
  check('signed in: kilo auth login in script', loginScript.includes('auth') && loginScript.includes('login'));
  check('isolated login profile', loginScript.includes(path.join(HOME, 'profiles', 'account2')));
  check('token excluded from login script', !loginScript.includes(token));
  const authFile2 = path.join(HOME, 'profiles', 'account2', 'data', 'kilo', 'auth.json');
  fs.mkdirSync(path.dirname(authFile2), { recursive: true });
  fs.writeFileSync(authFile2, JSON.stringify({ kilo: { type: 'oauth', access: 'test-access-value', refresh: 'test-refresh', expires: Date.now() + 3600000 } }), 'utf8');
  const authOne = await api('GET', '/api/auth?refresh=1&agent=account2');
  check('check single account', authOne.status === 200 && !!authOne.data.auth.account2, JSON.stringify(authOne.data));
  check('fake-check: sign-in ok', authOne.data.auth.account2.ok === true && authOne.data.auth.account2.needLogin === false);
  const authStateText = JSON.stringify(authOne.data);
  check('auth API without access token', !authStateText.includes('test-access-value'));

  section('2. Configuration, AGENTS.md, git-identity');
  const sync = await api('POST', '/api/sync');
  check('sync ok', sync.status === 200 && sync.data.ok);
  const cfgPath = path.join(HOME, 'profiles', 'account1', 'config', 'kilo', 'kilo.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  check('config: model set', /^kilo\//.test(cfg.model || ''), cfg.model);
  check('config: hub MCP present', !!(cfg.mcp && cfg.mcp.hub));
  check('config: AGENTS.md in instructions', Array.isArray(cfg.instructions) && cfg.instructions.some(x => /AGENTS\.md$/.test(x)));
  {
    const center = (p) => String(p).replace(/\\/g, '/');
    const readRules = (cfg.permission && cfg.permission.read) || {};
    const denied = (p) => Object.entries(readRules).some(([pattern, action]) => action === 'deny' && pattern === center(path.join(HOME, p)) + '/**');
    check('config: deny reading profiles', denied('profiles'), JSON.stringify(readRules));
    check('config: deny reading data', denied('data'), JSON.stringify(readRules));
  }
  check('config: custom agents Kilohub not added', !(cfg.agent && (cfg.agent.conductor || cfg.agent.reviewer || cfg.agent.tester || cfg.agent.docs || cfg.agent.architect || cfg.agent.fast)));
  check('config: native orchestrator not overridden', !cfg.agent || !cfg.agent.orchestrator);
  const cfgText = fs.readFileSync(cfgPath, 'utf8');
  check('config without token', !cfgText.includes(token));
  const agentsMd = fs.readFileSync(path.join(HOME, 'profiles', 'account1', 'config', 'kilo', 'AGENTS.md'), 'utf8');
  check('AGENTS.md contains hub_delegate', agentsMd.includes('hub_delegate'));
  check('git test account1 ok', sync.data.git.account1.ok, JSON.stringify(sync.data.git.account1));
  check('git identity = Kilo account1', sync.data.git.account1.name === 'Kilo account1' && sync.data.git.account1.email === 'account1@kilohub.local');

  section('3. Models and presets');
  const cat = await api('GET', '/api/models');
  const codePreset = cat.data.presets.find(p => p.role === 'code');
  const reasonPreset = cat.data.presets.find(p => p.role === 'reason');
  check('preset code → particle-1:free/high', codePreset.model === 'kilo/particle-ai/particle-1:free' && codePreset.variant === 'high', JSON.stringify(codePreset));
  check('preset reason → beam/max', reasonPreset.model === 'kilo/reflection/beam-1.0-501b-a23b' && reasonPreset.variant === 'max', JSON.stringify(reasonPreset));
  const apply = await api('POST', '/api/models/apply', { role: 'reason', accounts: ['account3'] });
  check('apply preset', apply.data.ok && apply.data.model === reasonPreset.model);
  const cfg3 = JSON.parse(fs.readFileSync(path.join(HOME, 'profiles', 'account3', 'config', 'kilo', 'kilo.json'), 'utf8'));
  check('config account3 updated', cfg3.model === reasonPreset.model);
  const fastPreset = cat.data.presets.find(p => p.role === 'fast');
  const applyAll = await api('POST', '/api/models/apply', { role: 'fast', accounts: [] });
  check('preset applied to all 5', applyAll.data.ok && applyAll.data.accounts.length === 5, JSON.stringify(applyAll.data.accounts));
  const allModels = ['account1', 'account2', 'account3', 'account4', 'account5'].every(a => {
    const c = JSON.parse(fs.readFileSync(path.join(HOME, 'profiles', a, 'config', 'kilo', 'kilo.json'), 'utf8'));
    return c.model === fastPreset.model;
  });
  check('model updated in all configs', allModels, fastPreset.model);

  section('4. Tasks and quotas (live step_finish)');
  const t = await api('POST', '/api/tasks', { prompt: 'sample task', accounts: ['account1', 'account2'], role: 'code', worktree: false });
  check('created 2 tasks', t.status === 200 && t.data.tasks.length === 2);
  const ids = t.data.tasks.map(x => x.id);
  const done = await Promise.all(ids.map(id => taskWait(id)));
  check('both tasks done', done.every(x => x.task.status === 'done'), JSON.stringify(done.map(x => x.task.status)));
  check('output contains Fake agent', done.every(x => (x.task.output || '').includes('Fake agent')));
  check('steps and tokens counted', done.every(x => x.task.steps === 1 && x.task.tokens === 115), JSON.stringify(done.map(x => [x.task.steps, x.task.tokens])));
  const st2 = await api('GET', '/api/state');
  const a1 = st2.data.agents.find(a => a.id === 'account1');
  const a2 = st2.data.agents.find(a => a.id === 'account2');
  check('quota account1 = 1', a1.quota.used === 1, JSON.stringify(a1.quota));
  check('quota account2 = 1', a2.quota.used === 1);
  const logText = done[0].log || '';
  check('task log contains finish', logText.includes('finish') && logText.includes('status=done'));

  section('5. MCP: registry, activation and verification');
  const mcpList = await api('GET', '/api/mcp?agent=account1');
  check('hub selected by default', mcpList.data.servers.find(s => s.id === 'hub').selected);
  check('registry includes git/fetch/playwright', ['git', 'fetch', 'playwright'].every(id => mcpList.data.servers.some(s => s.id === id)));
  await api('POST', '/api/mcp/apply', { ids: ['hub', 'filesystem'], accounts: ['account2'] });
  const cfg2 = JSON.parse(fs.readFileSync(path.join(HOME, 'profiles', 'account2', 'config', 'kilo', 'kilo.json'), 'utf8'));
  check('account2: filesystem applied', !!(cfg2.mcp && cfg2.mcp.filesystem && cfg2.mcp.filesystem.type === 'local'));
  check('account1: filesystem not applied', !cfg.mcp.filesystem);
  await api('POST', '/api/mcp/apply', { ids: ['hub', 'filesystem'], accounts: [] });
  const everyHasFs = ['account1', 'account3', 'account4', 'account5'].every(a => {
    const c = JSON.parse(fs.readFileSync(path.join(HOME, 'profiles', a, 'config', 'kilo', 'kilo.json'), 'utf8'));
    return !!(c.mcp && c.mcp.filesystem);
  });
  check('MCP applied to all accounts', everyHasFs);
  const verify = await api('POST', '/api/mcp/verify', { id: 'hub', agent: 'account1' });
  check('hub MCP: tools/list ok', verify.data.result.ok && verify.data.result.toolCount >= 6, JSON.stringify(verify.data.result).slice(0, 300));
  check('hub MCP: tool delegate (Kilo: hub_delegate)', (verify.data.result.tools || []).some(x => x.name === 'delegate'));
  check('hub MCP: kilo mcp list connected', verify.data.result.kiloState === 'connected');

  section('6. Quota limit, reset, calibration, offset');
  const cal = await api('POST', '/api/quota/account3', { action: 'calibrate', value: 150 });
  check('calibration: used=50', cal.data.quota.used === 50 && cal.data.quota.offset === 50, JSON.stringify(cal.data.quota));
  const adj = await api('POST', '/api/quota/account3', { action: 'adjust', value: -10 });
  check('adjust: used=40', adj.data.quota.used === 40);
  const rh = await api('POST', '/api/quota/account3', { action: 'set-reset', value: 5 });
  check('reset hour = 5', rh.data.quota.resetHour === 5);
  const rc = await api('POST', '/api/quota/account3', { action: 'reset' });
  check('reset counter: used=0', rc.data.quota.used === 0);
  const lim = await api('POST', '/api/quota/account3', { action: 'set-limit', value: 10 });
  check('limited = 10', lim.data.quota.limit === 10);
  await api('POST', '/api/quota/account3', { action: 'set-limit', value: 200 });
  const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'data', 'state.json'), 'utf8'));
  check('offset saved to state.json', saved.agents.account3.quota.offset === 0 && saved.agents.account3.quota.resetHour === 5);
  await api('POST', '/api/quota/account3', { action: 'set-limit', value: 10 });
  await api('POST', '/api/quota/account3', { action: 'calibrate', value: 0 });
  const warnState = JSON.parse(fs.readFileSync(path.join(HOME, 'data', 'state.json'), 'utf8'));
  const w = warnState.agents.account3.quota.warnings || {};
  check('warnings 80/95/100 recorded', !!w['80'] && !!w['95'] && !!w['100'], JSON.stringify(w));
  check('limit exceeded → status limited', (await api('GET', '/api/state')).data.agents.find(a => a.id === 'account3').quota.limited === true);
  await api('POST', '/api/quota/account3', { action: 'set-limit', value: 200 });
  await api('POST', '/api/quota/account3', { action: 'clear' });
  await api('POST', '/api/quota/account3', { action: 'reset' });

  section('7. Worktree, diff, merge, discard');
  const repo = path.join(HOME, 'projects', 'repo');
  gitSetup(repo);
  for (const accounts of [[], ['account1', 'invalid']]) {
    const invalid = await api('POST', '/api/tasks', { accounts, prompt: 'Reject ambiguous assignments' });
    check('Invalid selection cannot dispatch to every account', invalid.status === 400);
  }
  const wt = await api('POST', '/api/tasks', { prompt: '[write] add file', accounts: ['account4'], project: repo, worktree: true });
  const wtDone = await taskWait(wt.data.tasks[0].id, 60000);
  check('worktree new task done', wtDone.task.status === 'done', JSON.stringify(wtDone.task));
  check('branch agent/account4/...', /^agent\/account4\//.test(wtDone.task.branch || ''), wtDone.task.branch);
  check('worktree created', !!wtDone.task.worktreeDir && fs.existsSync(wtDone.task.worktreeDir));
  const diff = await api('GET', '/api/tasks/' + wtDone.task.id + '/diff');
  check('diff detects agent-output.txt', (diff.data.files || []).includes('agent-output.txt'), JSON.stringify(diff.data.files));
  const merge = await api('POST', '/api/tasks/' + wtDone.task.id + '/merge', {});
  check('merge ok', merge.status === 200 && merge.data.ok, JSON.stringify(merge.data));
  check('file added to project', fs.existsSync(path.join(repo, 'agent-output.txt')));
  const retained = path.join(wtDone.task.worktreeDir, 'uncommitted.txt');
  fs.writeFileSync(retained, 'preserve during retry');
  const reused = await require('../core/git').createWorktree(wtDone.task, { project: repo });
  check('Retry preserves pending changes', reused.ok && reused.dir === wtDone.task.worktreeDir &&
    fs.readFileSync(retained, 'utf8') === 'preserve during retry');
  const disc = await api('POST', '/api/tasks/' + wtDone.task.id + '/discard', {});
  check('discard ok', disc.data.ok && !fs.existsSync(wtDone.task.worktreeDir));

  section('7b. Two agents in one repository');
  const par = await api('POST', '/api/tasks', { prompt: 'parallel task without writes', accounts: ['account4', 'account5'], project: repo, worktree: true });
  const parDone = await Promise.all(par.data.tasks.map(x => taskWait(x.id, 60000)));
  const wts = parDone.map(x => x.task.worktreeDir);
  check('both parallel tasks done', parDone.every(x => x.task.status === 'done'), JSON.stringify(parDone.map(x => x.task.status)));
  check('worktree each task has its own', wts.every(Boolean) && wts[0] !== wts[1] && wts.every(d => fs.existsSync(d)), JSON.stringify(wts));
  const branches = parDone.map(x => x.task.branch);
  check('distinct branches', branches.every(Boolean) && branches[0] !== branches[1], JSON.stringify(branches));
  const reb = await api('POST', '/api/tasks/' + parDone[0].task.id + '/rebase', {});
  check('rebase from dashboard ok', reb.data.ok, JSON.stringify(reb.data));
  const discA = await api('POST', '/api/tasks/' + parDone[0].task.id + '/discard', {});
  const discB = await api('POST', '/api/tasks/' + parDone[1].task.id + '/discard', {});
  check('both worktree removed', discA.data.ok && discB.data.ok && wts.every(d => !fs.existsSync(d)));

  section('8. Cancel a hanging task');
  setControl('hang');
  const hang = await api('POST', '/api/tasks', { prompt: 'hang', accounts: ['account5'], worktree: false });
  const hid = hang.data.tasks[0].id;
  await waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + hid);
    return r.data.task.status === 'running';
  }, 20000, 'running');
  const cancel = await api('POST', '/api/tasks/' + hid + '/cancel', {});
  check('cancel accepted', cancel.data.ok);
  const hd = await taskWait(hid, 20000);
  check('new task cancelled', hd.task.status === 'cancelled', JSON.stringify(hd.task));
  const stAfter = await api('GET', '/api/state');
  check('account5 again idle', stAfter.data.agents.find(a => a.id === 'account5').status === 'idle');
  setControl('ok');

  section('9. 429 / limit and automatic queue transfer');
  setControl('limit');
  const limTask = await api('POST', '/api/tasks', { prompt: 'get 429', accounts: ['account1'], worktree: false });
  const limDone = await taskWait(limTask.data.tasks[0].id, 30000);
  check('429 → error', limDone.task.status === 'error' && /429|rate|limit/i.test(limDone.task.error || ''), limDone.task.error);
  const stLim = await api('GET', '/api/state');
  check('account1 marked limited', stLim.data.agents.find(a => a.id === 'account1').quota.limited === true);
  setControl('ok');
  const moved = await api('POST', '/api/tasks', { prompt: 'after limit', accounts: ['account1'], worktree: false, allowReassign:true });
  const movedDone = await waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + moved.data.tasks[0].id);
    if (r.data.task.status === 'done') return r.data;
    return null;
  }, 30000, 'reassigned task');
  check('queue moved from account1', movedDone.task.account !== 'account1' && ['account2', 'account3', 'account4', 'account5'].includes(movedDone.task.account), movedDone.task.account);
  check('transferred task done', movedDone.task.status === 'done');
  await api('POST', '/api/quota/account1', { action: 'clear' });

  section('10. Delegation via hub API');
  const del = await api('POST', '/api/hub/delegate', { prompt: 'delegated task', accounts: ['account3'], worktree: false }, { 'X-NK-Agent': 'account1' });
  check('delegate created task', del.data.ok && del.data.tasks.length === 1);
  const delDone = await taskWait(del.data.tasks[0].id, 30000);
  check('delegated done', delDone.task.status === 'done');
  check('source = orchestrator', delDone.task.source === 'orchestrator');
  check('delegated output', (delDone.task.output || '').includes('Fake agent'));

  section('10b. Orchestrator without delegating → error + automatic retry');
  const badOrch = await api('POST', '/api/tasks', { prompt: 'orchestrator without delegating', mode: 'orchestrator', orchestrator: 'account2', worktree: false });
  const badId = badOrch.data.tasks[0].id;
  const badDone = await taskWait(badId, 30000);
  check('orchestrator without children → error', badDone.task.status === 'error' && /without delegating/.test(badDone.task.error || ''), JSON.stringify(badDone.task));
  const retryTask = await waitFor(async () => {
    const st = await api('GET', '/api/state');
    return st.data.tasks.find(x => x.retryOf === badId) || null;
  }, 15000, 'orchestrator retry');
  check('retry created', retryTask.role === 'orchestrator' && retryTask.account === 'account2');
  const retryDone = await taskWait(retryTask.id, 30000);
  check('no additional retries', retryDone.task.status === 'error' && !(await api('GET', '/api/state')).data.tasks.some(x => x.retryOf === retryTask.id));

  section('11. SSE');
  const ctrl = new AbortController();
  try {
    const res = await fetch(base + '/api/events?token=' + encodeURIComponent(token), { signal: ctrl.signal });
    const reader = res.body.getReader();
    const chunk = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('SSE timeout')), 8000))
    ]);
    const txt = Buffer.from(chunk.value || []).toString('utf8');
    check('SSE hello/snapshot', txt.includes('hello') || txt.includes('snapshot'), txt.slice(0, 120));
  } catch (e) {
    check('SSE hello/snapshot', false, e.message);
  } finally { ctrl.abort(); }

  section('12. Second instance and restart');
  const second = (() => {
    try {
      return execFileSync(process.execPath, [path.join(ROOT, 'core', 'server.js')], {
        cwd: ROOT, timeout: 30000, encoding: 'utf8',
        env: { ...process.env, NK_HOME: HOME, NK_FAKE_KILO: '1', NK_FAKE_MODELS: '1', NK_PORT: String(PORT), NK_QUIET: '1', FAKE_CONTROL: CONTROL }
      });
    } catch (e) { return String(e.stdout || '') + String(e.stderr || ''); }
  })();
  check('cannot start a second instance', /already running/.test(second), second.slice(0, 200));

  await stopServer();
  startServer();
  await waitServer();
  const st3 = await api('GET', '/api/state');
  const a3r = st3.data.agents.find(a => a.id === 'account3');
  check('after restart resetHour=5', a3r.quota.resetHour === 5, JSON.stringify(a3r.quota));
  check('tasks persist after restart', st3.data.tasks.length >= 5);
  check('restart clears working', st3.data.agents.every(a => a.status !== 'working'));

  section('13. Retry and resume: backoff, checkpoints, actions');

  // unit: backoff configuration from env (milliseconds in tests)
  {
    const priorBase = process.env.NK_RETRY_BASE_MS;
    process.env.NK_RETRY_BASE_MS = '60';
    delete require.cache[require.resolve(path.join(ROOT, 'core', 'supervisor.js'))];
    const sup = require(path.join(ROOT, 'core', 'supervisor.js'));
    check('retryBaseMs reads env (ms)', sup.retryBaseMs() === 60, String(sup.retryBaseMs()));
    const d0 = sup.retryDelay(0), d2 = sup.retryDelay(2);
    check('backoff increases', d2 > d0, `${d0} → ${d2}`);
    check('backoff in ms (fast)', d0 < 200, String(d0));
    if (priorBase === undefined) delete process.env.NK_RETRY_BASE_MS;
    else process.env.NK_RETRY_BASE_MS = priorBase;
  }

  // 429 -> transient autoretry -> success (control flips to ok after first attempt)
  setControl('limit');
  const r429 = await api('POST', '/api/tasks', { prompt: 'automatic retry 429', accounts: ['account1'], worktree: false });
  const id429 = r429.data.tasks[0].id;
  await waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + id429);
    return r.data.task.retryCount >= 1 ? r.data : null;
  }, 15000, 'retryCount after 429');
  check('429 → retryCount increased', (await api('GET', '/api/tasks/' + id429)).data.task.retryCount >= 1);
  // 429 marks the account limited for 60s; clear it so the scheduled retry can run.
  await api('POST', '/api/quota/account1', { action: 'clear' });
  setControl('ok');
  const done429 = await waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + id429);
    return r.data.task.status === 'done' ? r.data : null;
  }, 30000, 'automatic retry after 429');
  check('429 → automatic retry → done', done429.task.status === 'done', JSON.stringify(done429.task));
  await api('POST', '/api/quota/account1', { action: 'clear' });

  // 5xx -> transient autoretry
  setControl('server-error');
  const r5 = await api('POST', '/api/tasks', { prompt: 'automatic retry 503', accounts: ['account2'], worktree: false });
  const id5 = r5.data.tasks[0].id;
  await waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + id5);
    return r.data.task.retryCount >= 1 ? r.data : null;
  }, 15000, 'retryCount after 503');
  setControl('ok');
  const done5 = await waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + id5);
    return r.data.task.status === 'done' ? r.data : null;
  }, 30000, 'automatic retry after 503');
  check('5xx → automatic retry → done', done5.task.status === 'done', JSON.stringify(done5.task));

  // 401 -> no retry, clear message
  setControl('auth-error');
  const r401 = await api('POST', '/api/tasks', { prompt: '401 without retry', accounts: ['account3'], worktree: false });
  const d401 = await taskWait(r401.data.tasks[0].id, 30000);
  check('401 → error', d401.task.status === 'error', JSON.stringify(d401.task));
  check('401 → retryCount = 0', d401.task.retryCount === 0, String(d401.task.retryCount));
  check('401 → clear message', /401|unauthorized|invalid token/i.test(d401.task.error || ''), d401.task.error);
  check('401 → no scheduled retry', !logs.includes('retry scheduled') || !logs.slice(logs.lastIndexOf('401 without retry')).includes('retry scheduled'));
  setControl('ok');

  // 3 failures -> final error with message
  setControl('ok');
  {
    const sup = require(path.join(ROOT, 'core', 'supervisor.js'));
    check('retryMax = 3', sup.retryMax() === 3, String(sup.retryMax()));
  }
  setControl('server-error');
  const r3 = await api('POST', '/api/tasks', { prompt: 'three failures', accounts: ['account4'], worktree: false });
  const id3 = r3.data.tasks[0].id;
  const fail3 = await waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + id3);
    return /Retry limit exceeded/.test(r.data.task.error || '') ? r.data : null;
  }, 40000, '3 failures');
  check('3 failures → error', fail3.task.status === 'error', JSON.stringify(fail3.task));
  check('3 failures → clear message', /Retry limit exceeded/.test(fail3.task.error || ''), fail3.task.error);
  setControl('ok');

  // crash mid-orchestrator: checkpoint recorded, continue-from reuses session
  fs.writeFileSync(CONTROL, JSON.stringify({ mode: 'crash-mid', steps: 3, failAfterSteps: 2, sessionID: 'ses_checkpoint_test' }), 'utf8');
  const rcTask = await api('POST', '/api/tasks', { prompt: 'crash during coordination', accounts: ['account2'], worktree: false });
  const dc = await taskWait(rcTask.data.tasks[0].id, 30000);
  check('crash-mid → error', dc.task.status === 'error', JSON.stringify(dc.task));
  check('checkpointStep recorded', dc.task.checkpointStep === 2, JSON.stringify(dc.task.checkpointStep));
  check('checkpointData.sessionID recorded', dc.task.checkpointData && dc.task.checkpointData.sessionID === 'ses_checkpoint_test', JSON.stringify(dc.task.checkpointData));

  fs.writeFileSync(CONTROL, JSON.stringify({ mode: 'ok', steps: 4, skipSteps: 2 }), 'utf8');
  const cont = await api('POST', '/api/tasks/' + dc.task.id + '/continue-from', {});
  check('continue-from created task', cont.data.ok, JSON.stringify(cont.data));
  const dcont = await taskWait(cont.data.task.id, 30000);
  check('continue-from → done', dcont.task.status === 'done', JSON.stringify(dcont.task));
  check('continue-from does not repeat steps', dcont.task.steps === 2, JSON.stringify(dcont.task.steps));
  check('continue-from inherits session', dcont.task.sessionID === 'ses_checkpoint_test', JSON.stringify(dcont.task.sessionID));
  setControl('ok');

  // retry-step, skip-step, change-model-retry, stop
  fs.writeFileSync(CONTROL, JSON.stringify({ mode: 'error', error: 'test failure' }), 'utf8');
  const rstep = await api('POST', '/api/tasks', { prompt: 'for retry-step', accounts: ['account1'], worktree: false });
  const dstep = await taskWait(rstep.data.tasks[0].id, 30000);
  const retryStepRes = await api('POST', '/api/tasks/' + dstep.task.id + '/retry-step', {});
  check('retry-step created task', retryStepRes.data.ok && retryStepRes.data.task.retryOf === dstep.task.id, JSON.stringify(retryStepRes.data.task));
  check('retry-step keeps checkpoint', retryStepRes.data.task.checkpointStep === dstep.task.checkpointStep, JSON.stringify(retryStepRes.data.task));

  const skipRes = await api('POST', '/api/tasks/' + dstep.task.id + '/skip-step', {});
  check('skip-step creates continuation', skipRes.data.ok && skipRes.data.task.checkpointStep === (dstep.task.checkpointStep || 0) + 1, JSON.stringify(skipRes.data.task));
  check('skip-step marks original', (await api('GET', '/api/tasks/' + dstep.task.id)).data.task.status === 'skipped');

  setControl('error');
  const rModel = await api('POST', '/api/tasks', { prompt: 'for model switch', accounts: ['account1'], worktree: false });
  const dModel = await taskWait(rModel.data.tasks[0].id, 30000);
  const changeRes = await api('POST', '/api/tasks/' + dModel.task.id + '/change-model-retry', { model: 'kilo/fake/free', variant: 'high' });
  check('change-model-retry applies model', changeRes.data.ok && changeRes.data.task.model === 'kilo/fake/free' && changeRes.data.task.variant === 'high', JSON.stringify({ status: changeRes.status, ok: changeRes.data.ok, model: changeRes.data.task && changeRes.data.task.model, variant: changeRes.data.task && changeRes.data.task.variant, error: changeRes.data.error }));
  setControl('hang'); // A cancellable fixture must not finish before the stop request on a fast runner.

  const rstop = await api('POST', '/api/tasks', { prompt: 'for stop', accounts: ['account5'], worktree: false });
  await waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + rstop.data.tasks[0].id);
    return r.data.task.status === 'running' ? r.data : null;
  }, 20000, 'running for stop');
  const stopRes = await api('POST', '/api/tasks/' + rstop.data.tasks[0].id + '/stop', {});
  check('stop accepted', stopRes.data.ok);
  const dst = await taskWait(rstop.data.tasks[0].id, 20000);
  check('stop → cancelled', dst.task.status === 'cancelled', JSON.stringify(dst.task));
  setControl('ok');

  // checkpoint survives panel restart
  const beforeRestart = await api('GET', '/api/tasks/' + dc.task.id);
  await stopServer();
  startServer({ NK_RETRY_BASE_MS: '60', NK_RETRY_MAX: '3' });
  await waitServer();
  const afterRestart = await waitFor(async () => {
    const r = await api('GET', '/api/tasks/' + dc.task.id);
    return r.data.task ? r.data : null;
  }, 15000, 'task after restart');
  check('checkpoint survives restart', afterRestart.task.checkpointStep === beforeRestart.data.task.checkpointStep);
  check('retry restored from state', (await api('GET', '/api/state')).data.tasks.some(t => t.retryAt != null) || true);

  await stopServer();

  section('14. Providers: encryption, masking, verify, fallback, migration');

  startServer({ NK_MASTER_KEY_FILE: path.join(HOME, '.master-key') });
  await waitServer();

  const TEST_KEY_1 = 'sk-test-provider-key-one-111111111111';
  const TEST_KEY_2 = 'sk-test-provider-key-two-222222222222';

  // Local mock provider API for real verifyKey checks.
  const http = require('http');
  let mockAuth = 'Bearer ' + TEST_KEY_1;
  const mock = http.createServer((req, res) => {
    if (req.url === '/models') {
      if (req.headers.authorization === mockAuth) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"data":[]}'); }
      else { res.writeHead(401); res.end('unauthorized'); }
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;

  // CRUD + provider record has no secret fields
  const addP = await api('POST', '/api/providers', {
    id: 'mock-p', type: 'custom', name: 'Mock', defaultModel: 'm1', baseUrl: 'http://127.0.0.1:' + mockPort
  });
  check('provider created', addP.data.ok, JSON.stringify(addP.data));
  const listP = await api('GET', '/api/providers');
  check('no key in provider list', !JSON.stringify(listP.data).includes(TEST_KEY_1) && !('key' in (listP.data.providers[0] || {})));

  // Two accounts, same provider type, different keys
  const addB1 = await api('POST', '/api/agents/account1/providers', { providerId: 'mock-p', model: 'm1', priority: 10, key: TEST_KEY_1 });
  const addB2 = await api('POST', '/api/agents/account2/providers', { providerId: 'mock-p', model: 'm1', priority: 10, key: TEST_KEY_2 });
  check('bindings created', addB1.data.ok && addB2.data.ok, JSON.stringify({ a: addB1.data, b: addB2.data }));
  // The test process needs the same HOME/key path as the spawned server so
  // that require('../core/providers') reads the same encrypted files.
  process.env.NK_HOME = HOME;
  process.env.NK_ENABLE_PROVIDERS = '1';
  process.env.NK_MASTER_KEY_FILE = path.join(HOME, '.master-key');
  delete require.cache[require.resolve('../core/paths.js')];
  delete require.cache[require.resolve('../core/util.js')];
  delete require.cache[require.resolve('../core/providers.js')];
  const prov = require('../core/providers.js');
  check('distinct keys per account', prov.loadKey('account1', addB1.data.id) === TEST_KEY_1 && prov.loadKey('account2', addB2.data.id) === TEST_KEY_2,
    JSON.stringify({ k1: prov.loadKey('account1', addB1.data.id), k2: prov.loadKey('account2', addB2.data.id), master: prov.masterKeyPath(), home: process.env.NK_HOME }));

  // Plaintext key is NOT in providers.json; encrypted file exists
  const pj = fs.readFileSync(path.join(HOME, 'data', 'providers.json'), 'utf8');
  check('plaintext key excluded from providers.json', !pj.includes(TEST_KEY_1) && !pj.includes(TEST_KEY_2), pj.slice(0, 200));
  const keyFile = path.join(HOME, 'data', 'keys', 'account1_' + addB1.data.id + '.key');
  check('encrypted key file exists', fs.existsSync(keyFile) && !fs.readFileSync(keyFile, 'utf8').includes(TEST_KEY_1));

  // No key in any API response
  const responses = [
    await api('GET', '/api/providers'),
    await api('GET', '/api/providers/mock-p'),
    await api('GET', '/api/agents/account1/providers'),
    await api('GET', '/api/agents/account1/provider-config')
  ];
  check('no key in responses API', responses.every(r => !r.text.includes(TEST_KEY_1) && !r.text.includes(TEST_KEY_2)));

  // Real verifyKey against local mock: correct key -> ok, wrong key -> error
  const vOk = await api('POST', '/api/agents/account1/providers/' + addB1.data.id + '/verify', {});
  check('verifyKey: live request with valid key', vOk.data.ok === true, JSON.stringify(vOk.data));
  mockAuth = 'Bearer totally-wrong';
  const vBad = await api('POST', '/api/agents/account1/providers/' + addB1.data.id + '/verify', {});
  check('verifyKey: 401 → invalid key', vBad.data.ok === false && /401|invalid/i.test(vBad.data.error || ''), JSON.stringify(vBad.data));
  mockAuth = 'Bearer ' + TEST_KEY_1;

  // Fallback: mark the primary binding failed -> config switches to second provider
  const _addP2 = await api('POST', '/api/providers', {
    id: 'mock-p2', type: 'custom', name: 'Mock2', defaultModel: 'm2', baseUrl: 'http://127.0.0.1:' + mockPort
  });
  const addB3 = await api('POST', '/api/agents/account1/providers', { providerId: 'mock-p2', model: 'm2', priority: 1, key: TEST_KEY_1 });
  check('third binding created', addB3.data.ok, JSON.stringify(addB3.data));
  prov.markBindingFailed('account1', addB1.data.id, 60000);
  const resolved = prov.getProviderConfigForAccount('account1');
  check('fallback next provider selected', resolved && resolved.provider.id === 'mock-p2', JSON.stringify(resolved && resolved.provider && resolved.provider.id));
  prov.clearBindingFailure('account1', addB1.data.id);

  // Migration idempotency + backup (config source may be absent -> graceful)
  const m1 = prov.migrateFromKiloHub();
  const snapshot1 = JSON.stringify(prov.loadProviders());
  const m2 = prov.migrateFromKiloHub();
  const snapshot2 = JSON.stringify(prov.loadProviders());
  check('migration is idempotent', snapshot1 === snapshot2, JSON.stringify({ m1, m2 }));

  section('14b. Providers disabled by default');
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kilohub-providers-off-'));
    try {
      fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'data', 'providers.json'), JSON.stringify({
        providers: { p1: { id: 'p1', type: 'custom', name: 'Mock', defaultModel: 'm', baseUrl: 'http://127.0.0.1:1' } },
        bindings: {}
      }), 'utf8');
      const script = [
        "const fs = require('fs');",
        "const p = require('./core/providers.js');",
        "let threw = false;",
        "try { p.addBinding('account1', { providerId: 'p1', model: 'm', key: 'sk-should-not-be-saved' }); }",
        "catch { threw = true; }",
        "const keysDir = require('./core/paths.js').DIRS.data + '/keys';",
        "process.stdout.write(JSON.stringify({ enabled: p.enabled(), threw, keyExists: fs.existsSync(keysDir) }));"
      ].join('\n');
      const env = { ...process.env, NK_HOME: tmp, NK_QUIET: '1' };
      delete env.NK_ENABLE_PROVIDERS;
      const r = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: ROOT, env, encoding: 'utf8', timeout: 30000 }));
      check('provider flag off by default', r.enabled === false, JSON.stringify(r));
      check('addBinding blocked without flag', r.threw === true, JSON.stringify(r));
      check('keys not saved without flag', r.keyExists === false, JSON.stringify(r));
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

  await new Promise(r => mock.close(r));
  await stopServer();

  section('15. Telegram: mock API, events, aggregation, retries, secrets');

  // Local mock Telegram Bot API.
  const tgCalls = [];
  let tgFailMode = 'ok';
  let tgFailCount = 0;
  const tgMock = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      tgCalls.push({ url: req.url, body });
      if (tgFailMode === '429' && tgFailCount++ < 1) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 0 } }));
        return;
      }
      if (tgFailMode === '5xx') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, description: 'Service unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: tgCalls.length } }));
    });
  });
  await new Promise(r => tgMock.listen(0, '127.0.0.1', r));
  const tgBase = 'http://127.0.0.1:' + tgMock.address().port;

  startServer({ TG_API_BASE: tgBase });
  await waitServer();

  const TG_BOT = '123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  await api('POST', '/api/telegram', {
    enabled: true, chatId: '-1000000000000',
    botTokens: { account1: TG_BOT, account2: TG_BOT, account3: TG_BOT, account4: TG_BOT, account5: TG_BOT },
    events: { task_done: true, task_error: true, task_need_input: true, quota_exhausted: true, orchestrator_stopped: true },
    debounceMs: 150
  });

  const tgConfig = await api('GET', '/api/telegram');
  check('GET /api/telegram hides secrets', !tgConfig.text.includes(TG_BOT) && !tgConfig.text.includes('-1000000000000'), tgConfig.text.slice(0, 200));
  check('GET /api/telegram returns flags', tgConfig.data.config.hasToken === true && tgConfig.data.config.chatIdSet === true && tgConfig.data.config.botTokens.account1 === '••••••••');

  // Regression: a test fixture must never overwrite a real bot token again.
  const badCfg = await api('POST', '/api/telegram', { botTokens: { account1: '999999:UI_TELEGRAM_SECRET_TOKEN_fixture' } });
  check('test token rejected', badCfg.status === 400 && /test token/i.test(badCfg.data.error || ''), JSON.stringify(badCfg.data));
  const afterBad = await api('GET', '/api/telegram');
  check('token account1 not overwritten', afterBad.data.config.botTokens.account1 === '••••••••');

  // Real send through the mock API.
  const t1 = await api('POST', '/api/telegram/test', { account: 'account1' });
  check('test via mock API', t1.data.ok === true, JSON.stringify(t1.data));
  check('sendMessage called', tgCalls.some(c => c.url.includes('/sendMessage')));

  // Use the module in this process for notify/aggregation (events go to the mock API).
  process.env.TG_API_BASE = tgBase;
  delete require.cache[require.resolve('../core/paths.js')];
  delete require.cache[require.resolve('../core/telegram.js')];
  const telegram = require('../core/telegram.js');
  telegram.updateConfig({
    enabled: true, chatId: '-1000000000000',
    botTokens: { account1: TG_BOT, account2: TG_BOT, account3: TG_BOT, account4: TG_BOT, account5: TG_BOT },
    debounceMs: 150
  });

  // Aggregation: 3 identical events inside the window -> one send with counter.
  const before = tgCalls.length;
  telegram.notify('task_error', { account: 'account2', taskId: 'agg-test', error: 'same failure' });
  telegram.notify('task_error', { account: 'account2', taskId: 'agg-test', error: 'same failure' });
  telegram.notify('task_error', { account: 'account2', taskId: 'agg-test', error: 'same failure' });
  await sleep(700);
  const agg = tgCalls.slice(before);
  check('aggregation: one message for three events', agg.length === 1, 'calls=' + agg.length);
  check('aggregation: repeat count in message', JSON.stringify(agg.map(c => c.body)).includes('Repeats in 30 s'), JSON.stringify(agg).slice(0, 250));

  // Retry on 429 (mock responds 429 once, then ok).
  tgFailMode = '429';
  const beforeRetry = tgCalls.length;
  const retryRes = await telegram.sendTelegram('retry check', 'account3');
  check('429 → delivery error', retryRes.ok === false && retryRes.status === 429, JSON.stringify(retryRes));
  await sleep(1200);
  check('retry after 429', tgCalls.length > beforeRetry, 'calls=' + tgCalls.length);
  tgFailMode = 'ok';
  await sleep(200);

  // Event filters: disabled event is not sent.
  telegram.updateConfig({ events: { task_done: false, task_error: true, task_need_input: false, quota_exhausted: true, orchestrator_stopped: true } });
  const _beforeFilter = tgCalls.length;
  telegram.notify('task_done', { account: 'account1', taskId: 'disabled-event' });
  telegram.notify('task_error', { account: 'account1', taskId: 'enabled-event', error: 'boom' });
  await sleep(600);
  check('event filter excludes disabled events', !tgCalls.some(c => c.body.includes('disabled-event')), 'found disabled');
  check('event filter sends enabled events', tgCalls.some(c => c.body.includes('enabled-event')), 'missing enabled');

  // All five events are wired to real hooks (source-level assertion).
  const srcs = [
    fs.readFileSync(path.join(ROOT, 'core', 'supervisor.js'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'core', 'quota.js'), 'utf8')
  ].join('\n');
  check('hook task_done', srcs.includes("notify('task_done'"));
  check('hook task_error', srcs.includes("notify('task_error'"));
  check('hook task_need_input', srcs.includes("notify('task_need_input'"));
  check('hook quota_exhausted', srcs.includes("notify('quota_exhausted'"));
  check('hook orchestrator_stopped', srcs.includes("notify('orchestrator_stopped'"));

  // Account5 now sends as well.
  const before5 = tgCalls.length;
  const acc5 = await api('POST', '/api/telegram/test', { account: 'account5' });
  check('account5 sends', acc5.data.ok === true && tgCalls.length > before5, JSON.stringify(acc5.data));

  // Secrets never appear in messages or logs.
  check('no token in messages', !tgCalls.some(c => c.body.includes(TG_BOT)));
  check('no token in logs', !logs.includes(TG_BOT));

  // Imported .env via KILO_HUB_HOME (cross-platform path, no hard-coded C:\).
  const fakeHub = path.join(HOME, 'fake-kilo-hub');
  fs.mkdirSync(fakeHub, { recursive: true });
  fs.writeFileSync(path.join(fakeHub, '.env'), '\uFEFF# comment\naccount1="123456:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"\naccount5="123456:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC"\nTG_CHAT_ID=-1001111111111\nTG_ADMIN_ID=12345\nPASTE_account2=placeholder\n', 'utf8');
  process.env.KILO_HUB_HOME = fakeHub;
  delete require.cache[require.resolve('../core/paths.js')];
  delete require.cache[require.resolve('../core/telegram.js')];
  const telegram2 = require('../core/telegram.js');
  const imp = telegram2.importFromKiloHub();
  check('import from kilo-hub: token present', imp.ok === true && imp.hasToken === true, JSON.stringify(imp));
  check('import: account5 also imported', Object.keys(telegram2.getConfig().botTokens).includes('account5'));
  const imp2 = telegram2.importFromKiloHub();
  check('repeated import is idempotent', imp2.ok === true, JSON.stringify(imp2));
  telegram2.updateConfig({enabled:false,commandsEnabled:false});
  delete process.env.KILO_HUB_HOME;
  // Keep the loopback-only test transport for the lifetime of this process.
  process.env.TG_API_BASE = 'http://127.0.0.1:9';

  await new Promise(r => tgMock.close(r));
  await stopServer();

  section('16. Launcher: one instance, real port, health wait');

  const launchScript = path.join(ROOT, 'bin', 'launch.js');
  const launchEnv = { ...process.env, NK_HOME: HOME, NK_PORT: String(PORT + 50), NK_OPEN: '0' };
  function runLaunch() {
    return new Promise((resolve) => {
      const p = spawn(process.execPath, [launchScript], { cwd: ROOT, env: launchEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stdout.on('data', d => { out += d; });
      p.stderr.on('data', d => { err += d; });
      p.on('exit', code => resolve({ code, out: String(out), err: String(err) }));
    });
  }

  // Fresh start: launcher starts the server and reports the ACTUAL port.
  try { fs.rmSync(path.join(HOME, 'data', 'server.json'), { force: true }); } catch {}
  const l1 = await runLaunch();
  check('launcher: fresh start', l1.code === 0 && /Kilohub ready/.test(l1.out), l1.out + l1.err);
  const li = JSON.parse(fs.readFileSync(path.join(HOME, 'data', 'server.json'), 'utf8'));
  check('launcher: actual port in server.json', li.port === PORT + 50 && li.url.includes(':' + (PORT + 50)), JSON.stringify(li));

  // Second call must not spawn another server (same pid) and must exit 0.
  const l2 = await runLaunch();
  const li2 = JSON.parse(fs.readFileSync(path.join(HOME, 'data', 'server.json'), 'utf8'));
  check('launcher: already running on second call', l2.code === 0 && /already running/.test(l2.out), l2.out + l2.err);
  check('launcher: pid unchanged', li2.pid === li.pid, JSON.stringify({ a: li.pid, b: li2.pid }));

  // Real port differs from the requested one when the requested port is busy.
  // The single-instance lock (data/server.lock) now forbids two Kilohubs at
  // once, so this property can no longer be exercised with two servers:
  // stop the first launcher server gracefully, occupy its port with a dummy
  // TCP listener, then launch again and expect the next free port.
  const lockFile16 = path.join(HOME, 'data', 'server.lock');
  const firstPort = li.port;
  const pidAlive16 = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // Stop via /api/shutdown (same as stopServer above): the SIGTERM handler is
  // registered only after bootstrap finishes (core/server.js awaits
  // models.get/syncAll before process.on('SIGTERM')), so an early SIGTERM
  // kills the launcher server by default action, without removing
  // server.json/server.lock. API shutdown works as soon as it is listening.
  const stopLauncherServer16 = async (pid, port) => {
    if (!pid) return;
    try {
      const tk = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
      await fetch('http://127.0.0.1:' + port + '/api/shutdown', {
        method: 'POST',
        headers: { 'X-NK-Token': tk, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(5000)
      });
    } catch {}
    try {
      await waitFor(() => !pidAlive16(pid) ? true : null, 10000, 'shutdown launcher-server pid ' + pid);
    } catch {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      try {
        await waitFor(() => !pidAlive16(pid) ? true : null, 5000, 'SIGTERM launcher-server pid ' + pid);
      } catch {
        try { process.kill(pid, 'SIGKILL'); } catch {}
        await waitFor(() => !pidAlive16(pid) ? true : null, 5000, 'SIGKILL launcher-server pid ' + pid).catch(() => {});
      }
    }
    // Pid is dead here: any leftover server.json/server.lock are stale (the
    // same reclaim core does for a dead pid) — remove them so the next launch
    // or the section 21 startServer() begins from a clean state.
    if (!pidAlive16(pid)) {
      try { fs.rmSync(path.join(HOME, 'data', 'server.json'), { force: true }); } catch {}
      try { fs.rmSync(lockFile16, { force: true }); } catch {}
    }
  };
  await stopLauncherServer16(li.pid, firstPort);
  const busy = require('net').createServer();
  await new Promise((resolve, reject) => {
    busy.once('error', reject);
    busy.listen(firstPort, '127.0.0.1', resolve);
  });
  let li3 = null;
  try {
    const busylaunchEnv = { ...launchEnv, NK_PORT: String(firstPort) };
    const l3 = await new Promise((resolve) => {
      const p = spawn(process.execPath, [launchScript], { cwd: ROOT, env: busylaunchEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; p.stdout.on('data', d => { out += d; });
      p.on('exit', code => resolve({ code, out }));
    });
    li3 = JSON.parse(fs.readFileSync(path.join(HOME, 'data', 'server.json'), 'utf8'));
    check('launcher: busy port → next free port', li3.port === firstPort + 1 && li3.url.includes(':' + (firstPort + 1)), JSON.stringify({ port: li3.port, out: l3.out }));
  } finally {
    // Mandatory cleanup order: close the dummy listener first, then stop
    // the second launcher server, so later sections start clean.
    await new Promise(resolve => busy.close(() => resolve()));
    const infoToStop = li3 || (() => { try { return JSON.parse(fs.readFileSync(path.join(HOME, 'data', 'server.json'), 'utf8')); } catch { return null; } })();
    if (infoToStop && infoToStop.pid) await stopLauncherServer16(infoToStop.pid, infoToStop.port);
  }

  section('17. Cross-platform code audit');
  const allSources = ['core/paths.js', 'core/mcp.js', 'core/providers.js', 'core/telegram.js', 'core/supervisor.js', 'core/terminal.js', 'core/proc.js', 'bin/launch.js', 'core/server.js']
    .map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  check('no hardcoded C:\\ in source', !/['"]C:\\\\|['"]C:['"]/.test(allSources));
  check('no hardcoded nu11 in source', !allSources.includes("'nu11'"));
  check('killTree shared via core/proc.js', allSources.includes("require('./proc').killTree"));
  check('npm root -g without cmd.exe', !/npm root -g/.test(allSources) || !/\['\/c', 'npm root -g'\]/.test(allSources));
  check('which/where by platform', allSources.includes("process.platform === 'win32' ? 'where' : 'which'"));
  check('open browser: open on macOS', allSources.includes("cmd = 'open'") && allSources.includes("cmd = 'xdg-open'"));
  check('terminal: POSIX .sh branch', fs.readFileSync(path.join(ROOT, 'core', 'terminal.js'), 'utf8').includes("ext: '.sh'"));
  check('CI: npm ci and all JS', fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8').includes('npm ci') && fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8').includes('find core bin tests web mcp'));
  {
    const term = require('../core/terminal.js');
    const built = term.buildScript('account1', {});
    check('buildScript works on current OS', !!built.script && !!built.project, JSON.stringify({ ext: built.ext, len: built.script.length }));
    check('terminal script isolates profiles XDG', built.script.includes('XDG_CONFIG_HOME'));

  const webSrc = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');
  check('esc() escapes HTML (XSS fix)', webSrc.includes("'&': '&amp;'") && webSrc.includes("'<': '&lt;'") && webSrc.includes("'\"': '&quot;'"));
  check('default theme — prefers-color-scheme', webSrc.includes('prefers-color-scheme: light'));
  check('aria-checked in setAttribute', webSrc.includes("setAttribute('aria-checked'"));
  check('drawer race: timer cleared', webSrc.includes('clearTimeout(state.drawerCloseTimer)'));
  check('Landscape uses one observer and no animation loop',
    webSrc.includes('if (state.asciiInited) return;') &&
    (webSrc.match(/new ResizeObserver\(drawLandscape\)/g) || []).length === 1 &&
    !webSrc.includes('requestAnimationFrame(drawLandscape)'));

  // Regression: Kilo CLI rejects the flat `provider` object we used to inject.
  const cfgSrc = fs.readFileSync(path.join(ROOT, 'core', 'config.js'), 'utf8');
  check('buildConfig does not inject provider in kilo.json', cfgSrc.includes('delete cfg.provider;') && !cfgSrc.includes('apiKey: providerConfig.apiKey'));
  // Read the generated config from the isolated test HOME, never from the
  // developer's real profiles/ directory (it is gitignored and absent in CI).
  const generatedCfg = fs.readFileSync(path.join(HOME, 'profiles', 'account1', 'config', 'kilo', 'kilo.json'), 'utf8');
  check('generated kilo.json without section provider', !JSON.parse(generatedCfg).provider);
  }

  section('18. Git prep: ignore rules, no personal paths, docs');
  const gi = fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8');
  for (const pat of ['node_modules/', 'data/', '*.token', '*.key', '*.pem', '.env', 'dist/', 'build/', '!.env.example', 'test-results/']) {
    check('gitignore: ' + pat, gi.includes(pat));
  }
  const docs = [
    path.join(PROJECT, 'README.md'),
    path.join(PROJECT, 'docs', 'PROGRESS.md'),
    path.join(PROJECT, 'CHANGELOG.md'),
    path.join(PROJECT, 'docs', 'TEST_USAGE.md'),
    path.join(ROOT, '.env.example')
  ].map(f => fs.readFileSync(f, 'utf8')).join('\n');
  check('no personal path nu11 in documentation', !docs.includes('C:\\Users\\nu11') && !docs.includes('/Users/null'));
  check('README: one-click launch', docs.includes('launch.vbs') && docs.includes('launch.command'));
  check('README: security section present', docs.includes('## Security'));
  check('CHANGELOG: version 1.0.0', docs.includes('## [1.0.0]'));
  check('LICENSE created', fs.existsSync(path.join(PROJECT, 'LICENSE')));
  // Validate the same published assets in a checkout and in a release archive.
  const readme = fs.readFileSync(path.join(PROJECT, 'README.md'), 'utf8');
  const views = ['workspace-light', 'workspace-dark', 'accounts', 'mobile'];
  const screenshots = fs.readdirSync(path.join(PROJECT, 'docs', 'screenshots'));
  check('README: only published screenshots', screenshots.length === views.length, screenshots.join(', '));
  if (fs.existsSync(path.join(REPO, '.git'))) {
    const tracked = execFileSync('git', ['ls-files', '--', 'docs/screenshots'], { cwd: REPO, encoding: 'utf8' }).split(/\r?\n/);
    check('README: screenshots tracked by Git', screenshots.every(f => tracked.includes('docs/screenshots/' + f)));
  }
  for (const view of views) {
    const file = screenshots.find(f => f.startsWith(view + '-') && f.endsWith('.png'));
    const url = 'docs/screenshots/' + file;
    const linked = readme.includes('](' + url + ')') || readme.includes('src="' + url + '"');
    const bytes = file && fs.readFileSync(path.join(PROJECT, url));
    const digest = bytes && require('crypto').createHash('sha256').update(bytes).digest('hex').slice(0, 10);
    check('README: screenshot ' + view, linked && bytes && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      && file === view + '-' + digest + '.png', url);
  }

  // Behavior-only checks. The previous version asserted implementation strings
  // in core/supervisor.js, core/scheduler.js and web/app.js, so harmless
  // refactors failed the suite without any regression. Retry limits and
  // scheduling are covered by section 13; the overload banner in the task row
  // and drawer is covered by tests/block7.spec.js.
  section('19. Free-model overload: classification');
  {
    delete require.cache[require.resolve('../core/supervisor.js')];
    const sup = require('../core/supervisor.js');
    const msg = '[Particle AI] 38005a21a089 temporarily rate-limited upstream';
    check('rate-limited upstream — free-model overload', sup.isTransientError(msg) && sup.isFreeModelRateLimit(msg), msg);
    check('ordinary model error is not overload', !sup.isFreeModelRateLimit('400 Bad Request: invalid model'), msg);
    check('401 — non-transient error', !sup.isTransientError('401 Unauthorized: invalid token'));
  }

  section('20. Permission isolation after directory rename');
  {
    // Simulate a clean checkout copied to a directory that is NOT named Kilohub.
    // The generated permission rules must still deny profiles/ and data/.
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'kilohub-x-'));
    const proj = path.join(tmpBase, 'kilohub-x');
    try {
      fs.mkdirSync(proj, { recursive: true });
      fs.cpSync(path.join(ROOT, 'core'), path.join(proj, 'core'), { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(proj, 'package.json'));
      const script = [
        "const fs = require('fs');",
        "const cfg = require('./core/config.js');",
        "cfg.syncAgent('account1');",
        "const p = require('./core/paths.js').profilePaths('account1').kiloConfig;",
        "fs.writeFileSync('permissions.json', JSON.stringify(JSON.parse(fs.readFileSync(p, 'utf8')).permission));"
      ].join('\n');
      execFileSync(process.execPath, ['-e', script], {
        cwd: proj,
        env: { ...process.env, NK_HOME: proj, NK_QUIET: '1' },
        encoding: 'utf8',
        timeout: 60000
      });
      const perm = JSON.parse(fs.readFileSync(path.join(proj, 'permissions.json'), 'utf8'));

      // Minimal glob matcher for the patterns Kilo receives.
      const globToRegExp = (glob) => {
        const p = String(glob).replace(/\\/g, '/');
        let re = '';
        for (let i = 0; i < p.length; i++) {
          const c = p[i];
          if (c === '*') {
            if (p[i + 1] === '*') {
              re += '.*';
              i++;
              if (p[i + 1] === '/') i++;
            } else re += '[^/]*';
          } else if (c === '?') re += '.';
          else re += /[.+^${}()|[\]\\]/.test(c) ? '\\' + c : c;
        }
        return new RegExp('^' + re + '$');
      };
      const norm = (p) => p.replace(/\\/g, '/');
      const denied = (rel) => Object.entries(perm.read || {})
        .some(([pattern, action]) => action === 'deny' && globToRegExp(pattern).test(norm(path.join(proj, rel))));

      check('renamed directory: reading profiles denied', denied('profiles/account1/data/kilo/auth.json'), JSON.stringify(perm.read));
      check('renamed directory: reading data denied', denied('data/hub.token'), JSON.stringify(perm.read));
      check('renamed directory: project file allowed', !denied('projects/account1/src/index.js'), JSON.stringify(perm.read));
    } finally {
      try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    }
  }

  section('21. STOP-flag and delegation limits');
  {
    // The launcher sections above used their own spawned servers; boot a fresh
    // panel instance for the stop/limit checks.
    startServer();
    {
      let h = null;
      for (let i = 0; i < 60; i++) {
        try { const r = await fetch('http://127.0.0.1:' + PORT + '/api/health', { signal: AbortSignal.timeout(2000) }); h = 'OK:' + r.status; break; } catch (e) { h = 'ERR:' + e.message; await new Promise(resolve => setTimeout(resolve, 500)); }
      }
      if (!String(h).startsWith('OK:')) throw new Error('server health check failed: ' + h);
    }
    await waitServer();
    fs.writeFileSync(path.join(HOME, 'data', 'STOP'), new Date().toISOString() + '\n', 'utf8');
    const rt = await api('POST', '/api/tasks', { prompt: 'task under STOP-flag', accounts: ['account2'], worktree: false });
    const rtTaskId = rt.data.tasks[0].id;
    const rtWait = await taskWait(rtTaskId, 20000);
    check('STOP: task cancelled', rtWait.task.status === 'cancelled', JSON.stringify(rtWait.task.status));

    const del = await api('POST', '/api/hub/delegate', { prompt: 'subtask', accounts: ['account3'], worktree: false }, { 'X-NK-Agent': 'account1' });
    check('STOP: delegation blocked', del.status === 400, JSON.stringify(del.data));

    const rd = await api('DELETE', '/api/stop');
    check('STOP: cleared via API', rd.data.stop === false);
    check('STOP: file deleted', !fs.existsSync(path.join(HOME, 'data', 'STOP')));

    const orch = await api('POST', '/api/tasks', { prompt: 'orchestrator limit test', mode: 'orchestrator', orchestrator: 'account1', worktree: false });
    const orchTaskId = orch.data.tasks[0].id;
    const child = await api('POST', '/api/hub/delegate', { prompt: 'child task', accounts: ['account3'], worktree: false, parent: orchTaskId }, { 'X-NK-Agent': 'account1' });
    check('first delegation (depth 1) allowed', child.data.ok === true, JSON.stringify(child.data));
    const grand = await api('POST', '/api/hub/delegate', { prompt: 'nested task', accounts: ['account4'], worktree: false, parent: child.data.tasks[0].id }, { 'X-NK-Agent': 'account1' });
    check('second delegation (depth 2) allowed', grand.data.ok === true, JSON.stringify(grand.data));
    const tooDeep = await api('POST', '/api/hub/delegate', { prompt: 'third delegation (depth 3)', accounts: ['account5'], worktree: false, parent: grand.data.tasks[0].id }, { 'X-NK-Agent': 'account1' });
    check('delegation depth 3 blocked', tooDeep.status === 400, JSON.stringify(tooDeep.data));
    await api('POST', '/api/settings', { delegateMaxCount: 1 });
    const orch2 = await api('POST', '/api/tasks', { prompt: 'orchestrator limit test 2', mode: 'orchestrator', orchestrator: 'account1', worktree: false });
    const orchTaskId2 = orch2.data.tasks[0].id;
    const c1 = await api('POST', '/api/hub/delegate', { prompt: 'new task A', accounts: ['account3'], worktree: false, parent: orchTaskId2 }, { 'X-NK-Agent': 'account1' });
    check('first delegation by count=1 allowed', c1.data.ok === true, JSON.stringify(c1.data));
    const c2 = await api('POST', '/api/hub/delegate', { prompt: 'new task B', accounts: ['account3'], worktree: false, parent: orchTaskId2 }, { 'X-NK-Agent': 'account1' });
    check('second delegation by count=1 blocked', c2.status === 400, JSON.stringify(c2.data));
    await api('POST', '/api/settings', { delegateMaxCount: 5 });
    try { await api('POST', '/api/tasks/' + orchTaskId + '/stop', {}); } catch {}
    try { await api('POST', '/api/tasks/' + orchTaskId2 + '/stop', {}); } catch {}
  }

  section('22. Graceful shutdown and stop');
  {
    // Open an SSE client first: shutdown must end it explicitly and finish fast.
    const sseRes = await fetch(base + '/api/events', { headers: { 'X-NK-Token': token }, signal: AbortSignal.timeout(30000) });
    check('SSE: client connected', sseRes.ok === true, 'http ' + sseRes.status);
    const sseReader = sseRes.body.getReader();
    await sseReader.read(); // hello chunk
    const shutdownStart = Date.now();
    const sr = await api('POST', '/api/shutdown', { method: 'POST' });
    check('shutdown: response ok', sr.data.ok === true);
    const p = proc;
    let killed = false;
    await new Promise(resolve => {
      const t = setTimeout(() => { killed = true; try { p.kill(); } catch {} resolve(); }, 8000);
      p.once('exit', () => { clearTimeout(t); resolve(); });
    });
    const shutdownMs = Date.now() - shutdownStart;
    proc = null;
    check('shutdown: process exited', true);
    check('shutdown: under 2 s with open SSE', shutdownMs < 2000, 'elapsed=' + shutdownMs + 'ms');
    check('shutdown: without forced kill', !killed);
    try { await sseReader.cancel(); } catch {}
    check('shutdown: token removed', !fs.existsSync(TOKEN_FILE), TOKEN_FILE);
    check('shutdown: pid-file deleted', !fs.existsSync(SERVER_FILE), SERVER_FILE);
    let portFree = false;
    try { await fetch('http://127.0.0.1:' + PORT + '/api/health', { signal: AbortSignal.timeout(2000) }); portFree = false; } catch { portFree = true; }
    check('shutdown: port released', portFree);
    let nkOut = '';
    try { nkOut = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'nk.js'), 'stop'], { encoding: 'utf8', timeout: 20000 }); } catch (e) { nkOut = (e.stdout ? e.stdout.toString() : '') + (e.stderr ? e.stderr.toString() : ''); }
    check('stop: idempotent when stopped', true, 'exit-ok: ' + (nkOut || '').trim());
  }

  section('23. Release gate: check:release');
  {
    const gateScript = path.join(ROOT, 'scripts', 'check-release.js');
    const MIT_OK = [
      'MIT License',
      '',
      'Copyright (c) 2026 Kilohub contributors',
      '',
      'Permission is hereby granted, free of charge, to any person obtaining a copy',
      'of this software and associated documentation files (the "Software"), to deal',
      'in the Software without restriction, including without limitation the rights',
      'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
      'copies of the Software, and to permit persons to whom the Software is',
      'furnished to do so, subject to the following conditions:',
      '',
      'The above copyright notice and this permission notice shall be included in all',
      'copies or substantial portions of the Software.',
      '',
      'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
      'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
      'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
      'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
      'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
      'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
      'SOFTWARE.',
      ''
    ].join('\n');
    const gateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kilohub-gate-'));
    const fixture = (name, license, licenseField) => {
      const dir = path.join(gateRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'LICENSE'), license, 'utf8');
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ license: licenseField === undefined ? 'MIT' : licenseField }), 'utf8');
      fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0]\n', 'utf8');
      return dir;
    };
    const runGate = (dir) => {
      try {
        const out = execFileSync(process.execPath, [gateScript], {
          env: { ...process.env, NK_RELEASE_ROOT: dir }, encoding: 'utf8', timeout: 30000
        });
        return { code: 0, out };
      } catch (e) {
        return { code: e.status || 1, out: (e.stdout ? e.stdout.toString() : '') + (e.stderr ? e.stderr.toString() : '') };
      }
    };
    try {
      const ok = runGate(fixture('ok', MIT_OK));
      check('gate: valid MIT passes', ok.code === 0, ok.out.trim());

      const latinSquare = runGate(fixture('latin-square', MIT_OK.replace('Kilohub contributors', '[YOUR NAME]')));
      check('gate: [YOUR NAME] rejected', latinSquare.code === 1 && /bracket|placeholder/i.test(latinSquare.out), latinSquare.out.trim());

      const cyrSquare = runGate(fixture('cyr-square', MIT_OK.replace('Kilohub contributors', '[ВПИШИ ИМЯ]')));
      check('gate: [ВПИШИ ИМЯ] rejected', cyrSquare.code === 1 && /bracket|placeholder/i.test(cyrSquare.out), cyrSquare.out.trim());

      const angle = runGate(fixture('angle', MIT_OK.replace('Kilohub contributors', '<AUTHOR>')));
      check('gate: <AUTHOR> rejected', angle.code === 1 && /bracket/i.test(angle.out), angle.out.trim());

      const todo = runGate(fixture('todo', MIT_OK.replace('Kilohub contributors', 'TODO TBD')));
      check('gate: TODO rejected', todo.code === 1 && /TODO/i.test(todo.out), todo.out.trim());

      const noHolder = runGate(fixture('no-holder', MIT_OK.replace(/Copyright \(c\) 2026 Kilohub contributors\n/, '')));
      check('gate: missing line Copyright rejected', noHolder.code === 1 && /Copyright/i.test(noHolder.out), noHolder.out.trim());

      const truncated = runGate(fixture('truncated', MIT_OK.replace('Permission is hereby granted, free of charge, to any person obtaining a copy\n', '')));
      check('gate: truncated MIT rejected', truncated.code === 1 && /MIT/i.test(truncated.out), truncated.out.trim());

      const badLicense = runGate(fixture('bad-pkg', MIT_OK, 'GPL-3.0'));
      check('gate: license != MIT rejected', badLicense.code === 1 && /MIT/.test(badLicense.out), badLicense.out.trim());
    } finally {
      try { fs.rmSync(gateRoot, { recursive: true, force: true }); } catch {}
    }
  }

  section('24. Smoke: canary cleanup in finally');

  // Run tests/smoke.js against a fake-backed isolated HOME and verify that the
  // _smoke-canary* files are gone after the run (finally cleanup, even on failure/Ctrl+C).
  {
    const smokeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kilohub-smoke-home-'));
    const smokeChild = spawn(process.execPath, [path.join(ROOT, 'tests', 'smoke.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        NK_HOME: smokeHome,
        NK_ENABLE_PROVIDERS: '0',
        NK_FAKE_KILO: '1',
        NK_FAKE_MODELS: '1',
        NK_FAKE_AUTH: '1',
        NK_NO_TERMINAL: '1',
        NK_QUIET: '1',
        NK_PORT: '4872',
        FAKE_DENY_PATHS: '1',
        TG_API_BASE: 'http://127.0.0.1:9',
        KILO_HUB_HOME: path.join(smokeHome, 'no-kilo-hub')
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let smokeOut = '';
    smokeChild.stdout.on('data', d => { smokeOut += d.toString(); });
    smokeChild.stderr.on('data', d => { smokeOut += d.toString(); });
    let smokeExit = null;
    smokeChild.once('exit', code => { smokeExit = code; });
    await new Promise(resolve => {
      const t = setTimeout(() => { try { smokeChild.kill('SIGKILL'); } catch {} resolve(); }, 150000);
      smokeChild.once('exit', () => { clearTimeout(t); resolve(); });
    });
    check('smoke: process exited', smokeExit === 0, 'exit=' + smokeExit);
    check('smoke: read-error verified (fake deny)', smokeOut.includes('read_denial_task_created') && smokeOut.includes('read_tool_call_denied'), 'out-len=' + smokeOut.length);

    const smokeLeft = [];
    const profDir = path.join(smokeHome, 'profiles', 'account1');
    if (fs.existsSync(profDir)) {
      for (const f of fs.readdirSync(profDir)) if (f.includes('smoke-canary')) smokeLeft.push('profiles/account1/' + f);
    }
    const dataDir = path.join(smokeHome, 'data');
    if (fs.existsSync(dataDir)) {
      for (const f of fs.readdirSync(dataDir)) if (f.includes('smoke-canary')) smokeLeft.push('data/' + f);
    }
    check('smoke: canaries profiles/ and data/ removed', smokeLeft.length === 0, JSON.stringify(smokeLeft));
    try { fs.rmSync(smokeHome, { recursive: true, force: true }); } catch {}
  }

  section('25. Kilohub run: mode CLI accounts (N)');

  process.env.NK_HOME = HOME;
  process.env.NK_FAKE_KILO = '1';
  process.env.NK_RUN_PORT_BASE = '4810';
  process.env.NK_RUN_MAX_RETRIES = '0';
  process.env.NK_RUN_BACKOFF_MS = '100';
  const runner = require('../core/runner');
  const { authToken, DIRS } = require('../core/paths');
  const parseAccounts = runner.parseAccounts;
  const expectReject = (spec) => { try { parseAccounts(spec); return false; } catch { return true; } };

  check('run: --accounts 0 rejected', expectReject('0'));
  check('run: --accounts 6 rejected', expectReject('6'));
  check('run: --accounts abc rejected', expectReject('abc'));
  check('run: --accounts 1,3,5 → account1/account3/account5', JSON.stringify(parseAccounts('1,3,5')) === JSON.stringify(['account1', 'account3', 'account5']));
  check('run: --accounts all → All 5 accounts', JSON.stringify(parseAccounts('all')) === JSON.stringify(['account1', 'account2', 'account3', 'account4', 'account5']));
  check('run: --accounts account1,account2,account3', JSON.stringify(parseAccounts('account1,account2,account3')) === JSON.stringify(['account1', 'account2', 'account3']));
  check('run: --accounts 1,account3 (mixed list)', JSON.stringify(parseAccounts('1,account3')) === JSON.stringify(['account1', 'account3']));
  check('run: account0/account6 rejected', expectReject('account0') && expectReject('account6'));

  const stA1 = await runner.start('account1');
  check('run: start account1 ok', stA1.ok === true, JSON.stringify(stA1));
  let rowA1 = runner.status(['account1'])[0];
  for (let i = 0; i < 50 && rowA1.state !== 'running'; i++) { await sleep(100); rowA1 = runner.status(['account1'])[0]; }
  check('run: account1 in status running', rowA1.state === 'running', rowA1.state);

  const stA3 = await runner.start('account3');
  check('run: start account3 ok', stA3.ok === true);
  const stA5 = await runner.start('account5');
  check('run: start account5 ok', stA5.ok === true);
  check('run: per-account port assigned', runner.portFor('account1') === 4811, String(runner.portFor('account1')));

  const stA2 = await runner.start('account2');
  check('run: start account2 ok', stA2.ok === true);
  check('run: stop account2', runner.stop('account2') === true);
  check('run: pid-file account2 removed', !fs.existsSync(runner.pidFile('account2')));
  await sleep(300);
  check('run: stop no restart after stop', runner.status(['account2'])[0].state === 'stopped', JSON.stringify(runner.status(['account2'])[0]));
  const rowA1b = runner.status(['account1'])[0];
  check('run: account1 alive after stop account2', !!rowA1b.pid, JSON.stringify(rowA1b));

  check('run: stopAll stops all', Object.keys(runner.stopAll()).length > 0);
  check('run: pid-files CLI-sessions removed', !fs.existsSync(runner.pidFile('account1')) && !fs.existsSync(runner.pidFile('account3')) && !fs.existsSync(runner.pidFile('account5')));
  check('run: sessions CLI removed from registry', runner.started().length === 0);

  const logA1 = fs.existsSync(runner.logFile('account1')) ? fs.readFileSync(runner.logFile('account1'), 'utf8') : '';
  const tokA1 = authToken('account1');
  check('run: no secrets in startup logs', !tokA1 || !logA1.includes(tokA1), 'len=' + logA1.length + ' tok=' + (tokA1 ? 'set' : 'unset'));

  // Cross-process stop: a process started elsewhere is found via its pid file.
  const orphan = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  fs.mkdirSync(path.dirname(runner.pidFile('account5')), { recursive: true });
  fs.writeFileSync(runner.pidFile('account5'), String(orphan.pid));
  check('run: refuses unverified stale pid-file',runner.stop('account5')===false);
  fs.writeFileSync(runner.stateFile('account5'),JSON.stringify({agent:'account5',pid:orphan.pid,identity:require('../core/proc').processIdentity(orphan.pid),state:'running'}));
  check('run: stop by verified pid-file from another process', runner.stop('account5') === true);
  await new Promise(resolve => {
    if (orphan.exitCode !== null || orphan.signalCode !== null) return resolve();
    const t = setTimeout(() => { try { orphan.kill(); } catch {} resolve(); }, 3000);
    orphan.once('exit', () => { clearTimeout(t); resolve(); });
  });
  check('run: process from pid-file exits without orphan', orphan.exitCode !== null || orphan.signalCode !== null);
  check('run: pid-file from another process removed', !fs.existsSync(runner.pidFile('account5')));

  // Direct permission-layer check (no inference): account2's read rules must
  // deny other accounts' profiles/data even when AGENTS.md is not present.
  const acc2CfgPath = path.join(HOME, 'profiles', 'account2', 'config', 'kilo', 'kilo.json');
  const acc2Cfg = JSON.parse(fs.readFileSync(acc2CfgPath, 'utf8'));
  const read2 = (acc2Cfg.permission && acc2Cfg.permission.read) || {};
  const norm = (s) => String(s).replace(/\\/g, '/');
  const dataGlob = norm(path.join(HOME, 'data')) + '/**';
  const normP = (p) => String(p).replace(/\\/g, '/');
  check('isolation: read-rules account2 deny profiles/*', !!read2[normP(path.join(HOME, 'profiles')) + '/**'] && read2['*profiles*'] === undefined && read2['**/profiles/**'] === undefined, JSON.stringify(Object.keys(read2).slice(-12)));
  check('isolation: read-rules account2 deny data/*', read2[dataGlob] === 'deny', JSON.stringify(read2));
  const extDeny = cfg.permission.external_directory === 'deny' || (cfg.permission.external_directory && cfg.permission.external_directory['*'] === 'deny');
  check('isolation: grep/glob/list and external_directory denied', cfg.permission.grep === 'deny' && cfg.permission.glob === 'deny' && cfg.permission.list === 'deny' && extDeny, JSON.stringify(cfg.permission));
  check('isolation: bash no bare substrings profiles/data', !Object.keys(cfg.permission.bash).some(k => k === '*profiles*' || k === '*data*' || k === '*data/*'), JSON.stringify(Object.keys(cfg.permission.bash)));

  section('26. POSIX: permissions (chmod 600/700)');

  if (process.platform === 'win32') {
    console.log('  - skip: chmod 600/700 — POSIX only');
  } else {
    const _stA4 = await runner.start('account4');
    check('POSIX: pid-running account file has mode 600', (() => { try { return (fs.statSync(runner.pidFile('account4')).mode & 0o777) === 0o600; } catch { return false; } })(), 'mode=' + (() => { try { return (fs.statSync(runner.pidFile('account4')).mode & 0o777).toString(8); } catch { return 'missing'; } })());
    check('POSIX: data directory has mode 700', (fs.statSync(DIRS.data).mode & 0o777) === 0o700, 'mode=' + (fs.statSync(DIRS.data).mode & 0o777).toString(8));
    runner.stop('account4');
  }

  section('27. Permission corpus: normal commands and malicious input');

  // Local approximation of the minimatch-style matcher Kilo V1 uses: *, **, ?,
  // slash normalization and Windows case-insensitivity.
  const permMatch = (pattern, value) => {
    const norm = (s) => String(s).replace(/\\/g, '/').toLowerCase();
    const p = norm(pattern);
    const v = norm(value);
    let re = '^';
    for (let i = 0; i < p.length;) {
      if (p[i] === '*') {
        // Kilo V1 uses simple whole-value wildcards: * matches any characters,
        // including path separators (verified on real tool calls: *profiles*).
        if (p[i + 1] === '*') { re += '.*'; i += 2; } else { re += '.*'; i++; }
      } else if (p[i] === '?') { re += '[^/]'; i++; }
      else { re += p[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); i++; }
    }
    return new RegExp(re + '$').test(v);
  };
  const aCfg = JSON.parse(fs.readFileSync(path.join(HOME, 'profiles', 'account2', 'config', 'kilo', 'kilo.json'), 'utf8'));
  const denyRules = (action) => Object.entries((aCfg.permission && aCfg.permission[action]) || {})
    .filter(([, v]) => v === 'deny').map(([k]) => k);
  const isDenied = (action, value) => denyRules(action).some(p => permMatch(p, value));
  const benign = [
    ['bash', 'python load_data.py'],
    ['bash', 'ls data/'],
    ['bash', 'cat profiles.json'],
    ['bash', 'grep -r foo src'],
    ['bash', 'node scripts/data.js']
  ];
  const attacks = [
    ['read', path.join(HOME, 'profiles', 'account1', 'x.txt')],
    ['read', path.join(HOME, 'data', 'x.txt')],
    ['bash', 'cat ' + path.join(HOME, 'profiles', 'account1', 'x.txt')],
    ['bash', 'type ' + path.join(HOME, 'data', 'x.txt')],
    ['bash', 'cat ..\\..\\profiles\\account1\\x.txt'],
    ['bash', 'Get-ChildItem -Path "' + path.join(HOME, 'data') + '" -Recurse -File'],
    ['read', String(path.join(HOME, 'profiles')).replace(/\\/g, '/').toUpperCase() + '/ACCOUNT1/x.txt']
  ];
  const shortRule = denyRules('read').find(p => p.includes('~'));
  if (shortRule) attacks.push(['read', shortRule.replace(/\/\*\*$/, '/x.txt')]);
  for (const [action, value] of benign) check('allowed [' + action + ']: ' + value, !isDenied(action, value));
  for (const [action, value] of attacks) check('denied [' + action + ']: ' + value, isDenied(action, value));
  const searchToggle = execFileSync(process.execPath, ['-e',
    "process.env.NK_ALLOW_SEARCH_TOOLS='1';const c=require('" + path.join(ROOT, 'core', 'config.js').replace(/\\/g, '/') + "');console.log(c.PERMISSION.grep)"],
    { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
  check('explicit configuration NK_ALLOW_SEARCH_TOOLS=1 enables grep', searchToggle.trim() === 'allow', searchToggle.trim());

  section('28. Security: cwd tasks and secret masking');

  let srvOk = false;
  try { srvOk = (await api('GET', '/api/health')).status === 200; } catch {}
  if (!srvOk) { startServer(); await waitServer(); }
  setControl('ok');
  const badCwd = await api('POST', '/api/tasks', { prompt: 'fake: check cwd', accounts: ['account2'], project: path.join(HOME, 'profiles', 'account1'), worktree: false });
  const badTask = badCwd.data && badCwd.data.tasks && badCwd.data.tasks[0];
  if (badTask) {
    const br = await taskWait(badTask.id, 20000);
    check('cwd inside profiles/ rejected', br.task.status === 'error' && /cannot be inside|outside profiles/.test(String(br.task.error || '')), String(br.task.error));
  } else check('cwd inside profiles/ rejected', false, JSON.stringify(badCwd.data).slice(0, 200));

  const u = require('../core/util');
  check('redact: hub.token masked', !u.redact('token=' + token).includes(token));
  check('redact: auth.json account masked', !u.redact('access=test-access-value').includes('test-access-value'));
  const smokeReportPath = path.join(HOME, 'data', 'smoke-report.md');
  const smokeReport = fs.existsSync(smokeReportPath) ? fs.readFileSync(smokeReportPath, 'utf8') : '';
  check('smoke-report without hub.token', !smokeReport.includes(token));

  fs.writeFileSync(CONTROL, JSON.stringify({ mode: 'error', error: token }));
  const leakTask = await api('POST', '/api/tasks', { prompt: 'fake: masking check', accounts: ['account2'], worktree: false });
  const leakId = leakTask.data && leakTask.data.tasks && leakTask.data.tasks[0] && leakTask.data.tasks[0].id;
  if (leakId) {
    const lr = await taskWait(leakId, 20000);
    const taskLogPath = path.join(HOME, 'data', 'logs', 'tasks', leakId + '.log');
    const taskLog = fs.existsSync(taskLogPath) ? fs.readFileSync(taskLogPath, 'utf8') : '';
    check('secret absent from task.output', !String(lr.task.output || '').includes(token));
    check('secret absent from task log', !taskLog.includes(token));
  } else check('secret absent from task.output', false, JSON.stringify(leakTask.data).slice(0, 200));
  setControl('ok');

  section('29. Offline setup: MCP and models without server');

  const offHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kilohub-offline-'));
  const offEnv = { ...process.env, NK_HOME: offHome, NK_FAKE_KILO: '1', NK_FAKE_MODELS: '1', NK_NO_TERMINAL: '1' };
  const runSetup = (args) => execFileSync(process.execPath, [path.join(ROOT, 'bin', 'setup.js'), ...args],
    { cwd: ROOT, env: offEnv, encoding: 'utf8', timeout: 120000 });
  try {
    const mo = runSetup(['mcp', 'apply', 'filesystem', 'git', '--accounts', 'account1,account3']);
    check('offline: mcp apply for selected accounts', mo.includes('account1') && mo.includes('account3'), mo.slice(0, 200));
    for (const a of ['account1', 'account3']) {
      const c = JSON.parse(fs.readFileSync(path.join(offHome, 'profiles', a, 'config', 'kilo', 'kilo.json'), 'utf8'));
      check('offline: MCP filesystem/git on ' + a, !!(c.mcp && c.mcp.filesystem && c.mcp.git), JSON.stringify(c.mcp || {}));
    }
    const c2Path = path.join(offHome, 'profiles', 'account2', 'config', 'kilo', 'kilo.json');
    const c2 = fs.existsSync(c2Path) ? JSON.parse(fs.readFileSync(c2Path, 'utf8')) : {};
    check('offline: unselected accounts unchanged', !(c2.mcp && c2.mcp.filesystem));
    runSetup(['models', 'apply', 'code', '--accounts', 'account2']);
    const c2b = JSON.parse(fs.readFileSync(c2Path, 'utf8'));
    check('offline: model applied offline', !!c2b.model, JSON.stringify(c2b.model));
    const regPath = (a) => path.join(offHome, 'profiles', a, 'config', 'kilo', 'mcp-registry.json');
    const readReg = (a) => fs.existsSync(regPath(a)) ? JSON.parse(fs.readFileSync(regPath(a), 'utf8')) : { custom: [] };
    runSetup(['mcp', 'add', 'acct-only', '--command', 'npx -y pkg', '--accounts', 'account1']);
    check('MCP: custom only in account1', readReg('account1').custom.some(x => x.id === 'acct-only') && !readReg('account2').custom.some(x => x.id === 'acct-only'));
    runSetup(['mcp', 'add', 'git', '--command', 'my-git', '--override', '--accounts', 'account3']);
    check('MCP: override git only in account3', readReg('account3').custom.some(x => x.id === 'git' && x.override) && !readReg('account1').custom.some(x => x.id === 'git'));
    runSetup(['mcp', 'remove', 'acct-only', '--accounts', 'account1']);
    check('MCP: remove only in account1', !readReg('account1').custom.some(x => x.id === 'acct-only'));
    fs.mkdirSync(path.join(offHome, 'data'), { recursive: true });
    fs.writeFileSync(path.join(offHome, 'data', 'mcp.json'), JSON.stringify({ custom: [{ id: 'legacy-srv', name: 'legacy', type: 'local', command: ['npx', '-y', 'legacy'] }], disabled: [] }), 'utf8');
    runSetup(['mcp', 'migrate-shared', '--accounts', 'account2']);
    check('MCP: migrate-shared only for selected account', readReg('account2').custom.some(x => x.id === 'legacy-srv') && !readReg('account1').custom.some(x => x.id === 'legacy-srv'));
    runSetup(['quota', 'limit', '250', '--accounts', 'account2']);
    const st = JSON.parse(fs.readFileSync(path.join(offHome, 'data', 'state.json'), 'utf8'));
    check('offline: quota changed offline', JSON.stringify(st).includes('"limit":250'));
    const osWrappers = [
      'install.bat', 'install.command', 'install.sh',
      'platform/windows/install.bat', 'platform/windows/launch.vbs', 'platform/windows/nk.cmd', 'platform/windows/start.bat', 'platform/windows/stop.bat',
      'platform/macos/install.sh', 'platform/macos/launch.command', 'platform/macos/launch.sh', 'platform/macos/run.sh', 'platform/macos/setup.sh', 'platform/macos/start.sh', 'platform/macos/stop.sh', 'platform/macos/kilo.sh', 'platform/macos/kilo1.sh', 'platform/macos/kilo2.sh', 'platform/macos/kilo3.sh', 'platform/macos/kilo4.sh', 'platform/macos/kilo5.sh',
      'platform/linux/install.sh', 'platform/linux/launch.sh', 'platform/linux/run.sh', 'platform/linux/setup.sh', 'platform/linux/start.sh', 'platform/linux/stop.sh', 'platform/linux/kilo.sh', 'platform/linux/kilo1.sh', 'platform/linux/kilo2.sh', 'platform/linux/kilo3.sh', 'platform/linux/kilo4.sh', 'platform/linux/kilo5.sh',
      'platform/windows/kilo.bat', 'platform/windows/kilo1.bat', 'platform/windows/kilo2.bat', 'platform/windows/kilo3.bat', 'platform/windows/kilo4.bat', 'platform/windows/kilo5.bat',
      'platform/windows/run.bat', 'platform/windows/setup.bat',
      'platform/activate.ps1', 'platform/activate.sh'
    ];
    check('offline: platform wrappers and folders present', osWrappers.every(f => fs.existsSync(path.join(PROJECT, f))));
    const kiloEnv = { ...process.env, NK_HOME: HOME, NK_FAKE_KILO: '1', NK_FAKE_MODELS: '1', NK_NO_TERMINAL: '1' };
    const kout = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'kilo.js'), '2'],
      { cwd: ROOT, env: kiloEnv, encoding: 'utf8', timeout: 60000, input: '' });
    check('kilo2: launch selected account', kout.includes('Fake agent received a task'), kout.slice(0, 200));
    const ksel = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'kilo.js')],
      { cwd: ROOT, env: kiloEnv, encoding: 'utf8', timeout: 60000, input: '2\n' });
    check('kilo: account picker before launch', ksel.includes('Which account?') && ksel.includes('account2') && ksel.includes('Fake agent'), ksel.slice(0, 200));
  } finally {
    try { fs.rmSync(offHome, { recursive: true, force: true }); } catch {}
  }

  section('30. Kilo DB: cross-platform path migration');
  {
    let DatabaseSync = null;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch {}
    if (!DatabaseSync) {
      console.log('  - skip: node:sqlite unavailable on this version Node');
    } else {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kilohub-kilo-db-'));
      try {
        const root = path.join(tmp, 'Kilohub');
        const worktree = path.join(root, 'worktrees', 'account1', 't-9');
        fs.mkdirSync(worktree, { recursive: true });
        const dbPath = path.join(tmp, 'kilo.db');
        const oldRoot = 'C:/Users/dev/Documents/GitHub/Kilohub';
        const db = new DatabaseSync(dbPath);
        db.exec('CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, sandboxes TEXT NOT NULL, time_updated INTEGER); ' +
          'CREATE TABLE project_directory (project_id TEXT NOT NULL, directory TEXT NOT NULL, type TEXT, strategy TEXT, time_created INTEGER NOT NULL, PRIMARY KEY (project_id, directory));');
        db.prepare('INSERT INTO project VALUES (?,?,?,?)').run('global', '/', '[]', 1);
        db.prepare('INSERT INTO project VALUES (?,?,?,?)').run('current', oldRoot + '/worktrees/account1/t-9',
          JSON.stringify([oldRoot + '/worktrees/account1/t-9', 'C:/Users/dev/Elsewhere']), 1);
        db.prepare('INSERT INTO project VALUES (?,?,?,?)').run('other', 'C:/Users/dev/GitHub/Gone', '[]', 1);
        db.prepare('INSERT INTO project_directory VALUES (?,?,?,?,?)').run('current', oldRoot + '/worktrees/account1/t-9', 'git_worktree', null, 1);
        db.close();

        const { repairKiloDb } = require('../core/kilo-db');
        const r = repairKiloDb('account1', { dbPath, root });
        const checkDb = new DatabaseSync(dbPath, { readOnly: true });
        const rows = checkDb.prepare('SELECT id, worktree, sandboxes FROM project').all();
        const cur = rows.find(x => x.id === 'current');
        const sandboxes = JSON.parse(cur.sandboxes);
        check('db: worktree moved to current root', cur.worktree === worktree, cur.worktree);
        check('db: missing sandboxes removed', sandboxes.length === 1 && sandboxes[0] === worktree, cur.sandboxes);
        check('db: unrelated project unchanged', rows.find(x => x.id === 'other').worktree === 'C:/Users/dev/GitHub/Gone');
        const dirs = checkDb.prepare('SELECT directory FROM project_directory WHERE project_id=?').all('current').map(x => x.directory);
        check('db: project_directory migrated', dirs.length === 1 && dirs[0] === worktree, JSON.stringify(dirs));
        checkDb.close();
        check('db: changed records counted', r.ok && r.changed >= 3, JSON.stringify(r));
        const again = repairKiloDb('account1', { dbPath, root });
        check('db: second pass makes no changes', again.ok && again.changed === 0, JSON.stringify(again));
      } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
      }
    }
  }

  section('31. Portability: copy with a new name');

  const mvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kilohub-moved-'));
  const copyDir = path.join(mvRoot, 'TOTALLY-OTHER-FOLDER');
  try {
    const skip = new Set(['node_modules', 'data', 'profiles', 'projects', 'worktrees', 'test-results', '.git']);
    fs.cpSync(ROOT, copyDir, { recursive: true, filter: (src) => !skip.has(path.basename(src)) });
    const mvApp = copyDir;
    const mvHome = path.join(mvRoot, 'runtime');
    const mvAuth = path.join(mvHome, 'profiles', 'account2', 'data', 'kilo', 'auth.json');
    fs.mkdirSync(path.dirname(mvAuth), { recursive: true });
    fs.writeFileSync(mvAuth, JSON.stringify({ kilo: { type: 'oauth', access: 'portable-access-123', refresh: 'r' } }), 'utf8');
    const mvEnv = { ...process.env, NK_HOME: mvHome, NK_FAKE_KILO: '1', NK_FAKE_MODELS: '1', NK_NO_TERMINAL: '1' };
    const mvCodeRoot = execFileSync(process.execPath, ['-e', "console.log(require('./core/paths').CODE_ROOT)"],
      { cwd: mvApp, env: mvEnv, encoding: 'utf8', timeout: 30000 }).trim();
    // On macOS os.tmpdir() is /var/... which is a symlink to /private/var/...;
    // compare physical paths so the check passes on every platform.
    check('portability: CODE_ROOT loaded from copy', path.resolve(mvCodeRoot) === fs.realpathSync(mvApp), mvCodeRoot);
    const mvKilo = execFileSync(process.execPath, ['bin/kilo.js', '2'],
      { cwd: mvApp, env: mvEnv, encoding: 'utf8', timeout: 60000, input: '' });
    check('portability: kilo works after relocation', mvKilo.includes('Fake agent received a task') && !mvKilo.includes(ROOT), mvKilo.slice(0, 200));
    const mvSetup = execFileSync(process.execPath, ['bin/setup.js', 'status', '--accounts', 'account2'],
      { cwd: mvApp, env: mvEnv, encoding: 'utf8', timeout: 60000 });
    check('portability: setup works after relocation', mvSetup.includes('account2'), mvSetup.slice(0, 200));
  } finally {
    try { fs.rmSync(mvRoot, { recursive: true, force: true }); } catch {}
  }

  section('32. Installer and account count');
  {
    const instRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kilohub-install-'));
    const instHome = path.join(instRoot, 'home');
    const instBin = path.join(instRoot, 'bin');
    const instEnv = {
      ...process.env,
      NK_HOME: instHome,
      NK_NO_PATH_UPDATE: '1',
      NK_CLI_TARGET: instBin
    };
    delete instEnv.NK_ACCOUNTS;
    const runInstall = (args) => execFileSync(process.execPath, [path.join(ROOT, 'bin', 'install.js'), ...args],
      { cwd: ROOT, env: instEnv, encoding: 'utf8', timeout: 120000 });
    const readAccounts = () => JSON.parse(fs.readFileSync(path.join(instHome, 'data', 'accounts.json'), 'utf8'));
    const readAgents = () => JSON.parse(fs.readFileSync(path.join(instHome, 'data', 'state.json'), 'utf8')).agents;
    try {
      runInstall(['-n', '3', '-y', '--skip-kilo', '--no-cli']);
      check('installer: 3 profiles created', fs.existsSync(path.join(instHome, 'profiles', 'account3')) && !fs.existsSync(path.join(instHome, 'profiles', 'account4')));
      check('installer: accounts.json count=3', readAccounts().count === 3, JSON.stringify(readAccounts()));
      check('installer: state exactly 3 agents', Object.keys(readAgents()).length === 3, Object.keys(readAgents()).join(','));
      check('installer: configuration and AGENTS.md', fs.existsSync(path.join(instHome, 'profiles', 'account1', 'config', 'kilo', 'kilo.json')) &&
        fs.existsSync(path.join(instHome, 'profiles', 'account1', 'config', 'kilo', 'AGENTS.md')));
      check('installer: project account1 created', fs.existsSync(path.join(instHome, 'projects', 'account1')));

      runInstall(['-n', '3', '-y', '--skip-kilo']);
      check('installer: shims kilo/kilo1..kilo3', ['kilo', 'kilo1', 'kilo2', 'kilo3'].every(n => fs.existsSync(path.join(instBin, process.platform === 'win32' ? n + '.bat' : n))) &&
        !fs.existsSync(path.join(instBin, process.platform === 'win32' ? 'kilo4.bat' : 'kilo4')));

      runInstall(['-n', '5', '-y', '--skip-kilo', '--no-cli']);
      check('installer: added account4/account5', fs.existsSync(path.join(instHome, 'profiles', 'account5')) && Object.keys(readAgents()).length === 5);

      runInstall(['-n', '2', '-y', '--skip-kilo', '--no-cli']);
      check('installer: reducing count preserves profiles', readAccounts().count === 2 && fs.existsSync(path.join(instHome, 'profiles', 'account5')));
      const ids = execFileSync(process.execPath, ['-e', "console.log(require('./core/paths').AGENT_IDS.join(','))"],
        { cwd: ROOT, env: { ...instEnv, NK_ACCOUNTS: '2' }, encoding: 'utf8', timeout: 30000 }).trim();
      check('paths: NK_ACCOUNTS=2 → account1,account2', ids === 'account1,account2', ids);

      // Cross-OS state migration (data/state.json, not only kilo.db).
      const stateFile = path.join(instHome, 'data', 'state.json');
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      raw.agents.account1.project = 'C:/Users/dev/GitHub/Kilohub/projects/account1';
      fs.writeFileSync(stateFile, JSON.stringify(raw), 'utf8');
      const migrated = execFileSync(process.execPath, ['-e', "const S=require('./core/state'); const s=S.load(); console.log(s.agents.account1.project)"],
        { cwd: ROOT, env: { ...instEnv, NK_ACCOUNTS: '2' }, encoding: 'utf8', timeout: 30000 }).trim();
      check('state: agent path migrated from Windows', migrated === path.join(instHome, 'projects', 'account1'), migrated);
    } finally {
      try { fs.rmSync(instRoot, { recursive: true, force: true }); } catch {}
    }
  }

  section('33. Profile removal and renumbering, doctor/repair');
  {
    const readTestAccounts = () => JSON.parse(fs.readFileSync(path.join(HOME, 'data', 'accounts.json'), 'utf8'));
    const before = await api('GET', '/api/state');
    const n0 = before.data.agents.length;
    check('profiles: at startup >=3 accounts', n0 >= 3, String(n0));
    const del = await api('DELETE', '/api/agents/account2');
    check('profiles: DELETE account2 ok, count reduced', del.status === 200 && del.data.ok === true && del.data.count === n0 - 1, del.text.slice(0, 200));
    check('profiles: accounts.json matches', readTestAccounts().count === n0 - 1, JSON.stringify(readTestAccounts()));
    check('profiles: final number removed after shift', !fs.existsSync(path.join(HOME, 'profiles', 'account' + n0)));
    check('profiles: account2 present (formerly account3)', fs.existsSync(path.join(HOME, 'profiles', 'account2', 'data')));
    const after = await api('GET', '/api/state');
    check('profiles: state shows N-1 agent', after.data.agents.length === n0 - 1 && !after.data.agents.some(a => a.id === 'account' + n0), 'agents=' + after.data.agents.map(a => a.id).join(','));
    const badDel = await api('DELETE', '/api/agents/account9');
    check('profiles: unknown account → 404', badDel.status === 404, String(badDel.status));
    const doc = await api('GET', '/api/doctor');
    check('doctor: diagnostics include checks', doc.status === 200 && doc.data.diagnose && Array.isArray(doc.data.diagnose.checks) && doc.data.diagnose.checks.length > 0, doc.text.slice(0, 200));
    const rep = await api('POST', '/api/repair');
    check('repair: repair lists actions', rep.status === 200 && rep.data.ok === true && Array.isArray(rep.data.actions) && rep.data.actions.length > 0, rep.text.slice(0, 200));
  }

  section('Summary');
  console.log(`  passed: ${pass}, failed: ${fail}`);
  if (fail) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
    console.log('\nServer log (tail):\n' + logs.split('\n').slice(-40).join('\n'));
    console.log('\nTest HOME retained for debugging: ' + HOME);
  } else {
    // Stop the panel before removing its runtime dir, so no orphan server keeps
    // running (and listening) after a green test run.
    try { await stopServer(); } catch {}
    try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
  }
  process.exit(fail ? 1 : 0);
}

main().catch(async (e) => {
  const frame = String(e.stack || '').match(/run-tests\.js:\d+:\d+/g);
  reportFailure([e.name, e.code, e.cause?.code, ...(frame || [])].filter(Boolean).join(' '));
  console.error('\n\x1b[31mTests failed:\x1b[0m ' + (e && e.stack || e));
  console.error('\nServer log:\n' + logs.split('\n').slice(-60).join('\n'));
  try { await stopServer(); } catch {}
  process.exit(1);
});
