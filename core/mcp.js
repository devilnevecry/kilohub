'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { DIRS, HOME_DIR, AGENT_IDS, profilePaths, agentEnv } = require('./paths');
const { readJson, writeJson, ensureDir } = require('./util');
const S = require('./state');
const log = require('./log');

const REGISTRY_FILE = path.join(DIRS.data, 'mcp.json');

const DEFAULTS = [
  {
    id: 'hub',
    name: 'NEWkilo Hub',
    description: 'Управление другими аккаунтами: список, квота, делегирование, ожидание, отмена.',
    type: 'local',
    command: ['node', path.join(__dirname, '..', 'mcp', 'hub-mcp.js')],
    environment: { NK_API: 'http://127.0.0.1:${port}', NK_AGENT: '${agent}', NK_TOKEN_FILE: '${home}/data/hub.token' },
    requires: [],
    builtin: true,
    always: true
  },
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Файловые операции в папке проекта аккаунта.',
    type: 'local',
    command: ['npx', '-y', '@modelcontextprotocol/server-filesystem@2.4.0', '${project}'],
    environment: {},
    requires: ['node'],
    builtin: true
  },
  {
    id: 'git',
    name: 'Git',
    description: 'Операции с git-репозиторием (Python mcp-server-git).',
    type: 'local',
    command: ['uvx', 'mcp-server-git'],
    environment: {},
    requires: ['uv'],
    builtin: true
  },
  {
    id: 'fetch',
    name: 'Fetch',
    description: 'Загрузка веб-страниц и markdown (Python mcp-server-fetch).',
    type: 'local',
    command: ['uvx', 'mcp-server-fetch'],
    environment: {},
    requires: ['uv'],
    builtin: true
  },
  {
    id: 'playwright',
    name: 'Playwright',
    description: 'Браузерная автоматизация и скриншоты (Chromium).',
    type: 'local',
    command: ['npx', '-y', '@playwright/mcp@latest', '--browser', 'chromium', '--headless'],
    environment: {},
    requires: ['node', 'playwright'],
    builtin: true
  }
];

function registryFile(agent) {
  // Per-account registry: each profile is self-contained and can be copied to
  // another device. Without an agent, read the legacy shared file (migration).
  return agent
    ? path.join(profilePaths(agent).kiloConfigDir, 'mcp-registry.json')
    : REGISTRY_FILE;
}

function readRegistry(agent) {
  const raw = readJson(registryFile(agent), { custom: [], disabled: [] });
  const custom = Array.isArray(raw.custom) ? raw.custom : [];
  const disabled = Array.isArray(raw.disabled) ? raw.disabled : [];
  return { custom, disabled };
}

function writeRegistry(reg, agent) {
  const file = registryFile(agent);
  ensureDir(path.dirname(file));
  writeJson(file, reg);
}

function all(agent) {
  const reg = readRegistry(agent);
  const out = DEFAULTS.map(e => ({ ...e }));
  for (const c of reg.custom) {
    const i = out.findIndex(x => x.id === c.id);
    const entry = { ...c, builtin: i >= 0, overridden: i >= 0 };
    if (i >= 0) out[i] = entry;
    else out.push({ ...entry, builtin: false });
  }
  return out;
}

function byId(id, agent) { return all(agent).find(x => x.id === id) || null; }

function port() {
  const info = readJson(path.join(DIRS.data, 'server.json'), null);
  return (info && info.port) || Number((S.get().settings || {}).port) || 4577;
}

function projectOf(agent) {
  const a = S.agent(agent);
  const dir = (a && a.project) || path.join(DIRS.projects, agent);
  ensureDir(dir);
  return dir;
}

function expand(value, agent) {
  return String(value)
    .replace(/\$\{port\}/g, String(port()))
    .replace(/\$\{home\}/g, HOME_DIR)
    .replace(/\$\{agent\}/g, agent)
    .replace(/\$\{project\}/g, projectOf(agent))
    .replace(/\$\{profile\}/g, profilePaths(agent).base);
}

function expandEntry(entry, agent) {
  const out = {
    ...entry,
    command: (entry.command || []).map(c => expand(c, agent)),
    environment: Object.fromEntries(Object.entries(entry.environment || {}).map(([k, v]) => [k, expand(v, agent)])),
    url: entry.url ? expand(entry.url, agent) : undefined
  };
  return out;
}

function configFor(agent) {
  const a = S.agent(agent);
  const selected = new Set([...(a.mcp || []), 'hub']);
  const mcp = {};
  for (const entry of all(agent)) {
    if (!selected.has(entry.id)) continue;
    const e = expandEntry(entry, agent);
    if (e.type === 'remote' || e.url) {
      mcp[e.id] = { type: 'remote', url: e.url, enabled: true, headers: e.headers || {} };
    } else {
      mcp[e.id] = { type: 'local', command: e.command, enabled: true };
      if (e.environment && Object.keys(e.environment).length) mcp[e.id].environment = e.environment;
    }
  }
  return mcp;
}

function selectedFor(agent) {
  const a = S.agent(agent);
  const sel = new Set([...(a.mcp || []), 'hub']);
  return all(agent).filter(x => sel.has(x.id)).map(x => x.id);
}

let availCache = null;

function which(cmd) {
  try {
    const tool = process.platform === 'win32' ? 'where' : 'which';
    const out = require('child_process').execFileSync(tool, [cmd], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || null;
  } catch { return null; }
}

function availability(force) {
  if (!force && availCache && Date.now() - availCache.at < 60000) return availCache.value;
  const out = { node: true, uv: false, playwright: false, git: false, python: false };
  out.git = !!which('git');
  out.python = !!which('python');
  out.uv = !!which('uvx');
  const home = require('os').homedir();
  const pwDirs = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || home, 'ms-playwright')]
    : process.platform === 'darwin'
      ? [path.join(home, 'Library', 'Caches', 'ms-playwright')]
      : [path.join(home, '.cache', 'ms-playwright')];
  out.playwright = pwDirs.some(d => fs.existsSync(d)) || !!which('playwright');
  availCache = { at: Date.now(), value: out };
  return out;
}

function quoteArg(a) {
  const s = String(a);
  return /\s|"/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s;
}

function spawnCommand(command, args, opts) {
  if (process.platform === 'win32') {
    const line = [command, ...args].map(quoteArg).join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], { ...opts, windowsHide: true });
  }
  return spawn(command, args, { ...opts, windowsHide: true });
}

function status(agent) {
  const avail = availability();
  const selected = new Set(selectedFor(agent));
  return {
    agent,
    tools: avail,
    servers: all(agent).map(e => ({
      id: e.id, name: e.name, description: e.description, type: e.type,
      command: e.command ? e.command.map(c => expand(c, agent)) : undefined,
      url: e.url ? expand(e.url, agent) : undefined,
      requires: e.requires || [],
      missing: (e.requires || []).filter(r => !avail[r]),
      builtin: !!e.builtin,
      always: !!e.always,
      selected: selected.has(e.id)
    }))
  };
}

function setForAgent(agent, ids) {
  const list = Array.from(new Set((ids || []).filter(id => byId(id, agent))));
  if (!list.includes('hub')) list.unshift('hub');
  S.updateAgent(agent, { mcp: list }, true);
  const cfg = require('./config');
  cfg.syncAgent(agent);
  S.emit('agent', S.publicAgent(S.agent(agent)));
  return list;
}

function apply(ids, accounts) {
  const list = (accounts && accounts.length ? accounts : AGENT_IDS).filter(a => AGENT_IDS.includes(a));
  const result = {};
  for (const a of list) result[a] = setForAgent(a, ids);
  log.info('MCP применены: ' + list.join(', ') + ' → ' + (ids || []).join(', '));
  return result;
}

function addCustom(input, accounts) {
  const list = (accounts && accounts.length ? accounts : AGENT_IDS).filter(a => AGENT_IDS.includes(a));
  if (!list.length) throw new Error('Укажи хотя бы один аккаунт');
  const id = String(input.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
  if (!id || id.length < 2) throw new Error('ID сервера: минимум 2 символа (a-z, 0-9, -, _)');
  let command = input.command;
  if (typeof command === 'string') command = command.trim().split(/\s+/).filter(Boolean);
  const isRemote = !!input.url;
  if (!isRemote && (!Array.isArray(command) || !command.length)) throw new Error('Укажи команду запуска или URL');
  const entry = {
    id,
    name: input.name || id,
    description: input.description || '',
    type: isRemote ? 'remote' : 'local',
    command: isRemote ? undefined : command,
    url: isRemote ? String(input.url) : undefined,
    environment: input.environment && typeof input.environment === 'object' ? input.environment : {},
    requires: Array.isArray(input.requires) ? input.requires : [],
    custom: true,
    override: !!input.override
  };
  const out = [];
  for (const a of list) {
    if (DEFAULTS.some(d => d.id === id) && !entry.override) {
      throw new Error('ID ' + id + ' занят встроенным сервером; для переопределения укажи override');
    }
    const reg = readRegistry(a);
    const i = reg.custom.findIndex(c => c.id === id);
    if (i >= 0) reg.custom[i] = entry;
    else reg.custom.push(entry);
    writeRegistry(reg, a);
    out.push(a);
  }
  log.info('Добавлен MCP-сервер ' + id + ': ' + out.join(', '));
  return { ...entry, accounts: out };
}

function removeCustom(id, accounts) {
  const list = (accounts && accounts.length ? accounts : AGENT_IDS).filter(a => AGENT_IDS.includes(a));
  let changed = 0;
  for (const a of list) {
    const reg = readRegistry(a);
    const before = reg.custom.length;
    reg.custom = reg.custom.filter(c => c.id !== id);
    if (reg.custom.length === before) continue;
    writeRegistry(reg, a);
    changed++;
    const s = S.agent(a);
    if (s.mcp && s.mcp.includes(id)) setForAgent(a, s.mcp.filter(x => x !== id));
  }
  if (!changed) throw new Error('Свой сервер не найден ни у одного аккаунта');
  log.info('Удалён MCP-сервер ' + id + ' у ' + list.join(', '));
  return true;
}

function migrateShared(accounts) {
  const legacy = readRegistry(null);
  const list = (accounts && accounts.length ? accounts : AGENT_IDS).filter(a => AGENT_IDS.includes(a));
  const out = {};
  for (const a of list) {
    const reg = readRegistry(a);
    let added = 0;
    for (const c of legacy.custom) {
      if (reg.custom.some(x => x.id === c.id)) continue;
      reg.custom.push(c);
      added++;
    }
    if (added) writeRegistry(reg, a);
    out[a] = added;
  }
  return out;
}

function killTree(pid) { require('./proc').killTree(pid); }

function probeLocal(entry, agent) {
  return new Promise((resolve) => {
    const env = { ...agentEnv(agent), ...(entry.environment || {}) };
    let child;
    const timer = setTimeout(() => {
      killTree(child && child.pid);
      resolve({ ok: false, tools: [], error: 'Таймаут проверки MCP (' + Math.round(TIMEOUT / 1000) + ' с)' });
    }, TIMEOUT);
    const done = (r) => { clearTimeout(timer); killTree(child && child.pid); resolve(r); };
    try {
      child = spawnCommand(entry.command[0], entry.command.slice(1), {
        cwd: projectOf(agent), env, stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (e) { clearTimeout(timer); return resolve({ ok: false, tools: [], error: e.message }); }
    let buf = '';
    let err = '';
    const tools = [];
    child.stdout.on('data', d => {
      buf += d.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1 && msg.result) {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
        }
        if (msg.id === 2 && msg.result) {
          for (const t of msg.result.tools || []) tools.push({ name: t.name, description: (t.description || '').slice(0, 160) });
          done({ ok: true, tools, error: null });
          return;
        }
        if (msg.error && msg.id === 2) { done({ ok: false, tools, error: msg.error.message || JSON.stringify(msg.error) }); return; }
      }
    });
    child.stderr.on('data', d => { err = (err + d.toString('utf8')).slice(-3000); });
    child.on('error', e => done({ ok: false, tools: [], error: e.message }));
    child.on('exit', code => {
      if (code !== null) setTimeout(() => done({ ok: tools.length > 0, tools, error: tools.length ? null : ('Процесс завершился с кодом ' + code + (err ? ': ' + err.split('\n').slice(-3).join(' ') : '')) }), 100);
    });
    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'newkilo', version: '1.0.0' } }
      }) + '\n');
    } catch {}
  });
}

const TIMEOUT = 40000;

async function probeRemote(entry) {
  try {
    const res = await fetch(entry.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(entry.headers || {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'newkilo', version: '1.0.0' } } }),
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) return { ok: false, tools: [], error: 'HTTP ' + res.status };
    return { ok: true, tools: [], error: null, note: 'Удалённый сервер ответил; список инструментов проверится при подключении Kilo' };
  } catch (e) { return { ok: false, tools: [], error: e.message }; }
}

function kiloMcpList(agent) {
  return new Promise((resolve) => {
    let bin;
    try { bin = require('./paths').findKiloBin(); } catch (e) { return resolve({ ok: false, error: e.message, servers: [] }); }
    const env = agentEnv(agent, { noColor: true });
    const args = bin.fake ? [bin.script, 'mcp', 'list'] : [bin.script, 'mcp', 'list'];
    const cmd = bin.fake ? process.execPath : process.execPath;
    execFile(cmd, args, { cwd: projectOf(agent), env, timeout: 90000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (e, stdout, stderr) => {
      const text = stripAnsi(String(stdout || '') + '\n' + String(stderr || ''));
      const servers = [];
      const re = /([✓✗○])\s+([A-Za-z0-9_.-]+)\s+(connected|failed|disabled)/g;
      let m;
      while ((m = re.exec(text))) servers.push({ mark: m[1], id: m[2], state: m[3] });
      resolve({ ok: servers.some(s => s.state === 'connected'), servers, error: servers.length ? null : (e ? 'kilo mcp list: ' + (e.message || 'ошибка') : null) });
    });
  });
}

function stripAnsi(s) { return s.replace(/\u001b\[[0-9;]*m/g, ''); }

async function verify(id, agent) {
  const entry = byId(id);
  if (!entry) throw new Error('MCP-сервер не найден: ' + id);
  const e = expandEntry(entry, agent);
  const started = Date.now();
  let result;
  if (e.type === 'remote' || e.url) result = await probeRemote(e);
  else result = await probeLocal(e, agent);
  let kilo = null;
  try { kilo = await kiloMcpList(agent); } catch (err) { kilo = { ok: false, error: err.message, servers: [] }; }
  const mine = kilo && kilo.servers ? kilo.servers.find(s => s.id === id) : null;
  const out = {
    id, agent, ok: !!(result.ok && (!mine || mine.state === 'connected')),
    tools: result.tools || [], toolCount: (result.tools || []).length,
    error: result.error || (mine && mine.state === 'failed' ? 'Kilo: failed' : null),
    note: result.note || null,
    kilo, kiloState: mine ? mine.state : null,
    ms: Date.now() - started, at: Date.now()
  };
  const a = S.agent(agent);
  const v = { ...(a.mcpVerify || {}), [id]: out };
  S.updateAgent(agent, { mcpVerify: v }, true);
  S.emit('mcp-verify', out);
  log.info(`MCP ${id}/${agent}: ${out.ok ? 'ok' : 'ошибка'}, инструментов ${out.toolCount}` + (out.error ? ' — ' + out.error : ''));
  return out;
}

async function verifyAll(agent) {
  const out = [];
  for (const id of selectedFor(agent)) {
    try { out.push(await verify(id, agent)); } catch (e) { out.push({ id, agent, ok: false, error: e.message, tools: [], toolCount: 0 }); }
  }
  return out;
}

function install(id) {
  return new Promise((resolve) => {
    const entry = byId(id);
    if (!entry) return resolve({ ok: false, log: 'Сервер не найден' });
    const need = (entry.requires || []).slice();
    if (!need.length) return resolve({ ok: true, log: 'Зависимости не требуются' });
    const steps = [];
    const run = (cmd, args, timeout) => new Promise(res => {
      steps.push('$ ' + [cmd, ...args].join(' '));
      const finalCmd = process.platform === 'win32' && /^(npx|npm|pnpm|yarn)$/i.test(cmd) ? (process.env.ComSpec || 'cmd.exe') : cmd;
      const finalArgs = finalCmd === cmd ? args : ['/d', '/s', '/c', [cmd, ...args].map(quoteArg).join(' ')];
      execFile(finalCmd, finalArgs, { timeout: timeout || 300000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (e, stdout, stderr) => {
        if (stdout) steps.push(String(stdout).trim().slice(-2000));
        if (stderr) steps.push(String(stderr).trim().slice(-2000));
        res(!e);
      });
    });
    (async () => {
      if (need.includes('uv')) {
        const has = await new Promise(r => execFile('uvx', ['--version'], { timeout: 10000 }, e => r(!e)));
        if (!has) {
          const py = process.platform === 'win32' ? 'python' : 'python3';
          const ok = await run(py, ['-m', 'pip', 'install', '--user', 'uv'], 300000);
          if (!ok) return resolve({ ok: false, log: steps.join('\n') });
          const installed = await new Promise(r => execFile('uvx', ['--version'], { timeout: 10000 }, e => r(!e)));
          if (!installed) {
            steps.push('uv установлен, но uvx не в PATH. Перезапусти терминал/пульт.');
            return resolve({ ok: false, log: steps.join('\n') });
          }
        }
      }
      if (need.includes('playwright')) {
        const ok = await run('npx', ['-y', 'playwright@latest', 'install', 'chromium'], 900000);
        if (!ok) return resolve({ ok: false, log: steps.join('\n') });
      }
      resolve({ ok: true, log: steps.join('\n') || 'Готово' });
    })().catch(e => resolve({ ok: false, log: steps.join('\n') + '\n' + e.message }));
  });
}

module.exports = {
  DEFAULTS, all, byId, status, configFor, selectedFor, setForAgent, apply, addCustom, removeCustom,
  migrateShared, registryFile,
  verify, verifyAll, install, probeLocal, kiloMcpList, stripAnsi, expandEntry
};
