'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { DIRS, HOME_DIR, AGENT_IDS, profilePaths, agentEnv } = require('./paths');
const { readJson, writeJson, ensureDir, redact } = require('./util');
const S = require('./state');
const log = require('./log');

const REGISTRY_FILE = path.join(DIRS.data, 'mcp.json');

const DEFAULTS = [
  {
    id: 'hub',
    name: 'Kilohub Hub',
    description: 'Manage accounts, quotas, delegation, waiting and cancellation.',
    type: 'local',
    command: [process.execPath, path.join(__dirname, '..', 'mcp', 'hub-mcp.js')],
    environment: { NK_API: 'http://127.0.0.1:${port}', NK_AGENT: '${agent}', NK_TOKEN_FILE: '${home}/data/hub.token' },
    requires: [],
    timeout: 330000,
    builtin: true,
    always: true
  },
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'File operations within the account project.',
    type: 'local',
    command: ['npx', '-y', '@modelcontextprotocol/server-filesystem@2.6.0', '${project}'],
    environment: {},
    requires: ['node'],
    builtin: true
  },
  {
    id: 'git',
    name: 'Git',
    description: 'Operations with Git repository (Python mcp-server-git).',
    type: 'local',
    command: ['uvx', 'mcp-server-git'],
    environment: {},
    requires: ['uv'],
    builtin: true
  },
  {
    id: 'fetch',
    name: 'Fetch',
    description: 'Fetch pages and markdown (Python mcp-server-fetch).',
    type: 'local',
    command: ['uvx', 'mcp-server-fetch'],
    environment: {},
    requires: ['uv'],
    builtin: true
  },
  {
    id: 'playwright',
    name: 'Playwright',
    description: 'Browser automation and screenshots (Chromium).',
    type: 'local',
    command: ['npx', '-y', '@playwright/mcp@0.0.88', '--browser', 'chromium', '--headless'],
    environment: {},
    requires: ['node', 'playwright'],
    builtin: true
  }
];

function registryFile(agent) {
  if (agent && !AGENT_IDS.includes(agent)) throw new Error('Unknown account');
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
    if (c.id === 'hub') continue; // Never replace the authenticated built-in bridge.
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

function expand(value, agent, runtimeProject = false) {
  return String(value)
    .replace(/\$\{port\}/g, String(port()))
    .replace(/\$\{home\}/g, HOME_DIR)
    .replace(/\$\{agent\}/g, agent)
    .replace(/\$\{project\}/g, runtimeProject ? '{env:NK_PROJECT}' : projectOf(agent))
    .replace(/\$\{profile\}/g, profilePaths(agent).base);
}

function expandEntry(entry, agent, runtimeProject = false) {
  const out = {
    ...entry,
    command: (entry.command || []).map(c => expand(c, agent, runtimeProject)),
    environment: Object.fromEntries(Object.entries(entry.environment || {}).map(([k, v]) => [k, expand(v, agent, runtimeProject)])),
    headers: Object.fromEntries(Object.entries(entry.headers || {}).map(([k, v]) => [k, expand(v, agent, runtimeProject)])),
    url: entry.url ? expand(entry.url, agent, runtimeProject) : undefined
  };
  return out;
}

function configFor(agent) {
  const a = S.agent(agent);
  if (!a) throw new Error('Unknown account');
  const selected = new Set([...(a.mcp || []), 'hub']);
  const mcp = {};
  for (const entry of all(agent)) {
    if (!selected.has(entry.id)) continue;
    const e = expandEntry(entry, agent, true);
    if (e.type === 'remote' || e.url) {
      mcp[e.id] = { type: 'remote', url: e.url, enabled: true, headers: e.headers || {} };
    } else {
      mcp[e.id] = { type: 'local', command: e.command, enabled: true };
      if (e.environment && Object.keys(e.environment).length) mcp[e.id].environment = e.environment;
    }
    if (Number.isFinite(e.timeout)) mcp[e.id].timeout = e.timeout;
  }
  return mcp;
}

function selectedFor(agent) {
  const a = S.agent(agent);
  if (!a) throw new Error('Unknown account');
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

function spawnCommand(command,args,opts) {
  const inv=require('./proc').npmInvocation(command,args);
  if (process.platform==='win32' && /\.(bat|cmd)$/i.test(inv.file)) {
    throw new Error('Use an executable or explicit Node.js entrypoint for custom MCP commands on Windows');
  }
  return spawn(inv.file,inv.args,{...opts,windowsHide:true,detached:process.platform!=='win32'});
}

function maskUrl(url) {
  try { const u = new URL(url); u.search = ''; u.hash = ''; u.username = ''; u.password = ''; return u.toString(); } catch { return '[invalid URL]'; }
}

function status(agent) {
  const avail = availability();
  const selected = new Set(selectedFor(agent));
  return {
    agent,
    tools: avail,
    servers: all(agent).map(e => ({
      id: e.id, name: e.name, description: e.description, type: e.type,
      command: e.command ? e.command.map(c => redact(expand(c, agent))) : undefined,
      url: e.url ? maskUrl(expand(e.url, agent)) : undefined,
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
  log.info('MCP applied: ' + list.join(', ') + ' → ' + (ids || []).join(', '));
  return result;
}

function validatedRemote(value) {
  let u;
  try { u = new URL(String(value)); } catch { throw new Error('Enter a valid MCP URL'); }
  if (u.username || u.password) throw new Error('Do not put credentials in an MCP URL; use headers');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) {
    throw new Error('Remote MCP requires HTTPS or local HTTP');
  }
  return u.toString();
}

function stringMap(value, name) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.entries(value).some(([k, v]) => typeof v !== 'string' || /[\r\n]/.test(k))) {
    throw new Error(name + ' must contain string values');
  }
  return { ...value };
}

function addCustom(input, accounts) {
  const list = (accounts && accounts.length ? accounts : AGENT_IDS).filter(a => AGENT_IDS.includes(a));
  if (!list.length) throw new Error('Select at least one account');
  const id = String(input.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
  if (!id || id.length < 2 || id.length > 64) throw new Error('Server ID must be 2–64 characters (a-z, 0-9, -, _)');
  if (id === 'hub') throw new Error('The built-in hub is reserved and cannot be overridden');
  let command = input.command;
  if (typeof command === 'string') command = command.trim().split(/\s+/).filter(Boolean);
  const isRemote = !!input.url;
  if (!isRemote && (!Array.isArray(command) || !command.length || command.some(c => typeof c !== 'string' || !c.trim()))) throw new Error('Enter a launch command or URL');
  const entry = {
    id,
    name: input.name || id,
    description: input.description || '',
    type: isRemote ? 'remote' : 'local',
    command: isRemote ? undefined : command,
    url: isRemote ? validatedRemote(input.url) : undefined,
    environment: stringMap(input.environment, 'Environment'),
    headers: stringMap(input.headers, 'Headers'),
    requires: Array.isArray(input.requires) ? input.requires : [],
    custom: true,
    override: !!input.override,
    ...(Number.isFinite(Number(input.timeout)) ? { timeout: Math.max(5000, Math.min(360000, Number(input.timeout))) } : {})
  };
  const out = [];
  for (const a of list) {
    if (DEFAULTS.some(d => d.id === id) && !entry.override) {
      throw new Error('ID ' + id + ' reserved by a built-in server; to override specify override');
    }
    const reg = readRegistry(a);
    const i = reg.custom.findIndex(c => c.id === id);
    if (i >= 0) reg.custom[i] = entry;
    else reg.custom.push(entry);
    writeRegistry(reg, a);
    out.push(a);
  }
  log.info('Added MCP-server ' + id + ': ' + out.join(', '));
  return { id: entry.id, name: entry.name, type: entry.type, accounts: out };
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
  if (!changed) throw new Error('No accounts have this custom server');
  log.info('Removed MCP-server ' + id + ' on ' + list.join(', '));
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

function resolveEnv(value, env = process.env) {
  return String(value).replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
    if (!env[name]) throw new Error('Required environment variable is missing: ' + name);
    return env[name];
  });
}

function probeLocal(entry, agent) {
  return new Promise((resolve) => {
    const base = agentEnv(agent, { project: projectOf(agent) });
    let env, command;
    try {
      env = { ...base, ...Object.fromEntries(Object.entries(entry.environment || {}).map(([k,v]) => [k,resolveEnv(v,base)])) };
      command = entry.command.map(v => resolveEnv(v,env));
    } catch (e) { return resolve({ ok: false, tools: [], error: e.message }); }
    let child;
    let settled = false;
    const timer = setTimeout(() => {
      done({ ok: false, tools: [], error: 'MCP verification timed out (' + Math.round(TIMEOUT / 1000) + ' s)' });
    }, TIMEOUT);
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); killTree(child && child.pid); resolve({ ...r, error: r.error ? redact(r.error) : null }); };
    try {
      child = spawnCommand(command[0], command.slice(1), {
        cwd: projectOf(agent), env, stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (e) { clearTimeout(timer); return resolve({ ok: false, tools: [], error: e.message }); }
    let buf = '';
    let err = '';
    const tools = [];
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdin.on('error', () => done({ ok:false, tools:[], error:'MCP closed its input during initialization' }));
    child.stdout.on('data', d => {
      buf += d;
      if (buf.length > 1024 * 1024) return done({ ok: false, tools: [], error: 'MCP response too large' });
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1 && msg.error) return done({ ok: false, tools: [], error: 'MCP initialize rejected' });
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
      if (code !== null) setTimeout(() => done({ ok: tools.length > 0, tools, error: tools.length ? null : ('Process exited with code ' + code + (err ? ': ' + err.split('\n').slice(-3).join(' ') : '')) }), 100);
    });
    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'kilohub', version: '1.0.0' } }
      }) + '\n');
    } catch {}
  });
}

const TIMEOUT = 40000;

async function probeRemote(entry) {
  try {
    const url = validatedRemote(entry.url);
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...Object.fromEntries(Object.entries(entry.headers || {}).map(([k,v]) => [k,resolveEnv(v)])) };
    const rpc = async (id, method, params) => {
      const payload = { jsonrpc: '2.0', method, ...(id === undefined ? {} : { id }), ...(params ? { params } : {}) };
      const res = await fetch(url, {
        method: 'POST', headers, body: JSON.stringify(payload),
        redirect: 'error', signal: AbortSignal.timeout(20000)
      });
      if (!res.ok) throw new Error('MCP HTTP ' + res.status + (res.status === 401 || res.status === 403 ? ' — authorization required' : ''));
      if (res.headers.get('mcp-session-id')) headers['Mcp-Session-Id'] = res.headers.get('mcp-session-id');
      if (id === undefined) { if (res.body) await res.body.cancel(); return null; }
      if (!res.body) throw new Error('MCP returned no response');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let found = null;
      const isSse = (res.headers.get('content-type') || '').includes('text/event-stream');
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          if (buf.length > 1024 * 1024) throw new Error('MCP response too large');
          if (isSse) {
            const events = buf.split(/\r?\n\r?\n/);
            buf = events.pop();
            for (const event of events) {
              const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
              if (!data) continue;
              const obj = JSON.parse(data);
              if (obj.id === id) { found = obj; break; }
            }
            if (found) break;
          }
        }
        if (!isSse) found = JSON.parse(buf + decoder.decode());
        if (!found || found.jsonrpc !== '2.0' || found.id !== id || !found.result || found.error) throw new Error('MCP returned an invalid JSON-RPC result');
        return found.result;
      } finally { await reader.cancel().catch(() => {}); }
    };
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'kilohub', version: '1.1.0' } });
    if (!['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(init.protocolVersion)) throw new Error('Unsupported MCP protocol version');
    headers['MCP-Protocol-Version'] = init.protocolVersion;
    await rpc(undefined, 'notifications/initialized');
    const list = await rpc(2, 'tools/list', {});
    if (!Array.isArray(list.tools)) throw new Error('MCP did not return a valid tool list');
    const tools = list.tools.filter(t => t && typeof t.name === 'string').map(t => ({ name: t.name, description: String(t.description || '').slice(0, 160) }));
    return { ok: true, tools, error: null };
  } catch (e) { return { ok: false, tools: [], error: redact(e.message) }; }
}

function kiloMcpList(agent) {
  return new Promise((resolve) => {
    let bin;
    try { bin = require('./paths').findKiloBin(); } catch (e) { return resolve({ ok: false, error: e.message, servers: [] }); }
    const env = agentEnv(agent, { noColor: true, project: projectOf(agent) });
    const args = bin.fake ? [bin.script, 'mcp', 'list'] : [bin.script, 'mcp', 'list'];
    const cmd = bin.fake ? process.execPath : process.execPath;
    execFile(cmd, args, { cwd: projectOf(agent), env, timeout: 90000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (e, stdout, stderr) => {
      const text = stripAnsi(String(stdout || '') + '\n' + String(stderr || ''));
      const servers = [];
      const re = /([✓✗○])\s+([A-Za-z0-9_.-]+)\s+(connected|failed|disabled)/g;
      let m;
      while ((m = re.exec(text))) servers.push({ mark: m[1], id: m[2], state: m[3] });
      resolve({ ok: servers.some(s => s.state === 'connected'), servers, error: servers.length ? null : (e ? 'kilo mcp list: ' + (e.message || 'failed') : null) });
    });
  });
}

function stripAnsi(s) { return s.replace(/\u001b\[[0-9;]*m/g, ''); }

async function verify(id, agent) {
  const entry = byId(id, agent);
  if (!entry) throw new Error('MCP-server not found for ' + agent + ': ' + id);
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
  log.info(`MCP ${id}/${agent}: ${out.ok ? 'ok' : 'failed'}, tools ${out.toolCount}` + (out.error ? ' — ' + out.error : ''));
  return out;
}

async function verifyAll(agent) {
  const out = [];
  for (const id of selectedFor(agent)) {
    try { out.push(await verify(id, agent)); } catch (e) { out.push({ id, agent, ok: false, error: e.message, tools: [], toolCount: 0 }); }
  }
  return out;
}

function install(id, agent = AGENT_IDS[0]) {
  return new Promise((resolve) => {
    const entry = byId(id, agent);
    if (!entry) return resolve({ ok: false, log: 'Server not found' });
    const need = (entry.requires || []).slice();
    if (!need.length) return resolve({ ok: true, log: 'No dependencies needed' });
    const steps = [];
    const run = (cmd, args, timeout) => new Promise(res => {
      steps.push('$ ' + [cmd, ...args].join(' '));
      let inv;
      try { inv=require('./proc').npmInvocation(cmd,args); } catch(e) { steps.push(e.message); return res(false); }
      execFile(inv.file, inv.args, { timeout: timeout || 300000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (e, stdout, stderr) => {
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
            steps.push('uv installed but uvx missing from PATH. Restart the terminal or dashboard.');
            return resolve({ ok: false, log: steps.join('\n') });
          }
        }
      }
      if (need.includes('playwright')) {
        const ok = await run('npx', ['--yes', '--package=@playwright/mcp@0.0.88', 'playwright', 'install', 'chromium'], 900000);
        if (!ok) return resolve({ ok: false, log: steps.join('\n') });
      }
      resolve({ ok: true, log: steps.join('\n') || 'Done' });
    })().catch(e => resolve({ ok: false, log: steps.join('\n') + '\n' + e.message }));
  });
}

module.exports = {
  DEFAULTS, all, byId, status, configFor, selectedFor, setForAgent, apply, addCustom, removeCustom,
  migrateShared, registryFile,
  verify, verifyAll, install, probeLocal, probeRemote, kiloMcpList, stripAnsi, expandEntry
};
