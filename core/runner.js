'use strict';
/* Kilohub run: direct per-account Kilo CLI processes (no hub, no orchestrator).
 * Each launched account gets its own isolated HOME (via agentEnv), its own port,
 * pid file and token source (profiles/<account>/data/kilo/auth.json). Runs are
 * tracked per account so one failing account never stops the others. */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DIRS, AGENT_IDS, ensureProfile, findKiloBin, agentEnv } = require('./paths');
const { killTree, pidAlive, processIdentity } = require('./proc');
const { redact } = require('./util');

const MAX_RESTARTS = Math.max(0, Number(process.env.NK_RUN_MAX_RETRIES || 2));
const BACKOFF_BASE_MS = Math.max(0, Number(process.env.NK_RUN_BACKOFF_MS || 2000));
// Cap for a single incomplete line (no newline yet) per stream: an endless
// line from the child must not grow the buffer without bound.
const LINE_BUF_MAX = 1024 * 1024;
const LINE_BUF_TAIL = 64 * 1024;

function runDir(agent) { return path.join(DIRS.data, 'runs', agent); }
function pidFile(agent) { return path.join(runDir(agent), 'kilo.pid'); }
function stateFile(agent) { return path.join(runDir(agent), 'state.json'); }
function logFile(agent) { return path.join(runDir(agent), 'kilo.log'); }

function portFor(agent) {
  const n = Number(String(agent).replace(/\D/g, ''));
  const base = Number(process.env.NK_RUN_PORT_BASE || 4800);
  return base + (Number.isFinite(n) ? n : 0);
}

function parseAccounts(spec) {
  const parts = String(spec || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Usage: nk run --accounts <all|N|1,3,5|account1,account2>');
  if (parts.length === 1 && parts[0].toLowerCase() === 'all') return AGENT_IDS.slice();
  const agents = [];
  const max = AGENT_IDS.length;
  for (const p of parts) {
    const lower = p.toLowerCase();
    const named = lower.match(/^account(\d+)$/);
    const numbered = /^\d+$/.test(p);
    if (!named && !numbered) {
      throw new Error('Invalid account: "' + p + '" — expected account1..account' + max + ' or 1..' + max + ' (comma-separated list)');
    }
    const id = 'account' + (named ? named[1] : p);
    if (AGENT_IDS.indexOf(id) === -1) throw new Error('Account "' + p + '" out of range 1..' + max + ' — available: account1 … account' + max);
    if (agents.indexOf(id) === -1) agents.push(id);
  }
  return agents;
}

function readState(agent) {
  try { return JSON.parse(fs.readFileSync(stateFile(agent), 'utf8')); } catch { return null; }
}

const entries = new Map();
const timers = new Map();
const stoppingAgents = new Set();

function appendLogLine(agent, text) {
  const line = String(text == null ? '' : text).trim();
  if (!line) return;
  try {
    fs.appendFileSync(logFile(agent), '[' + agent + '] ' + redact(line) + '\n');
  } catch { /* best effort */ }
}

function attachLog(agent, child) {
  // Separate line buffers per stream: a shared buffer interleaves partial
  // stdout/stderr lines into each other mid-line.
  const bufs = { stdout: '', stderr: '' };
  const truncated = { stdout: false, stderr: false };
  const onData = (stream) => (d) => {
    let buf = bufs[stream] + d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    if (lines.length) truncated[stream] = false;
    for (const l of lines) appendLogLine(agent, l);
    if (buf.length > LINE_BUF_MAX) {
      if (!truncated[stream]) {
        appendLogLine(agent, `${stream} truncated: single line exceeds 1 MB`);
        truncated[stream] = true;
      }
      buf = buf.slice(-LINE_BUF_TAIL);
    }
    bufs[stream] = buf;
  };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', onData('stdout'));
  child.stderr.on('data', onData('stderr'));
  child.once('close', (code) => {
    if (bufs.stdout) appendLogLine(agent, bufs.stdout);
    if (bufs.stderr) appendLogLine(agent, bufs.stderr);
    bufs.stdout = '';
    bufs.stderr = '';
    if (stoppingAgents.has(agent)) return;
    const st = readState(agent) || {};
    if (st.state === 'stopped') return;
    const st2 = Object.assign({}, st, { state: 'exited', pid: child.pid, exitCode: code, endedAt: Date.now() });
    try { fs.writeFileSync(stateFile(agent), JSON.stringify(st2, null, 2)); } catch {}
    scheduleRestart(agent);
  });
}

function scheduleRestart(agent) {
  const st = readState(agent) || {};
  if (st.state === 'stopped') return;
  const attempt = Number(st.restartAttempts || 0) + 1;
  if (attempt > MAX_RESTARTS) return;
  const state = Object.assign({}, st, { restartAttempts: attempt });
  try { fs.writeFileSync(stateFile(agent), JSON.stringify(state, null, 2)); } catch {}
  const delay = BACKOFF_BASE_MS * Math.pow(2, Math.max(0, attempt - 1));
  const t = setTimeout(() => {
    timers.delete(agent);
    void start(agent);
  }, delay);
  t.unref?.();
  timers.set(agent, t);
}

async function start(agent) {
  const st = readState(agent);
  if (entries.has(agent)) return {ok:true,agent,pid:entries.get(agent).child.pid,port:portFor(agent),already:true};
  if (st && st.state==='running' && pidAlive(Number(st.pid))) {
    const identity=processIdentity(Number(st.pid));
    if (st.identity && identity===st.identity) return {ok:true,agent,pid:st.pid,port:st.port,already:true};
    if (!st.identity || !identity) return {ok:false,error:'Previous process cannot be verified; inspect PID '+st.pid+' before restarting'};
  }
  try { fs.rmSync(pidFile(agent), { force: true }); } catch {}
  ensureProfile(agent);
  let bin;
  try { bin = findKiloBin(); } catch (e) { return { ok: false, error: e.message }; }
  const env = agentEnv(agent);
  const child = spawn(bin.node, [bin.script], {
    cwd: process.env.NK_RUN_CWD || process.cwd(),
    env, windowsHide: true, detached: process.platform !== 'win32'
  });
  const entry = { child, startedAt: Date.now(), state: 'running' };
  entries.set(agent, entry);
  stoppingAgents.delete(agent);
  const restartAttempts = Number((st && st.restartAttempts) || 0);
  const st2 = { agent, pid: child.pid, identity:processIdentity(child.pid), port: portFor(agent), startedAt: Date.now(), state: 'running', restarts: restartAttempts, restartAttempts };
  try { fs.mkdirSync(runDir(agent), { recursive: true }); fs.writeFileSync(stateFile(agent), JSON.stringify(st2, null, 2)); } catch {}
  fs.writeFileSync(pidFile(agent), String(child.pid));
  if (process.platform !== 'win32') {
    try { fs.chmodSync(pidFile(agent), 0o600); } catch { /* best effort */ }
    try { fs.chmodSync(runDir(agent), 0o700); } catch { /* best effort */ }
  }
  if (process.platform !== 'win32') { try { fs.chmodSync(DIRS.data, 0o700); } catch { /* best effort */ } }
  attachLog(agent, child);
  return { ok: true, pid: child.pid, port: portFor(agent), agent };
}

function status(agents) {
  const out = [];
  for (const a of agents) {
    const st = readState(a) || { state: 'unknown' };
    const e = entries.get(a);
    const alive = !!(e && e.child.exitCode === null && e.child.signalCode === null);
    const state = st && st.state === 'stopped' ? 'stopped' : (e ? (alive ? 'running' : 'exited') : (st.state || 'unknown'));
    out.push({ agent: a, state, pid: (e ? e.child.pid : st.pid) || null, port: st.port || null, startedAt: st.startedAt || null, error: st.error || null, alive });
  }
  return out;
}

function started() { return Array.from(entries.keys()); }

function stop(agent) {
  const e = entries.get(agent);
  const st = readState(agent);
  // The pid file is authoritative for the current run; state.json may be stale.
  let pid = null;
  try { pid = Number(fs.readFileSync(pidFile(agent), 'utf8').trim()) || null; } catch {}
  if (!pid && e) pid = e.child.pid;
  if (!pid && st && st.pid) pid = st.pid;
  if (!e && pidAlive(Number(pid)) && (!st?.identity || processIdentity(Number(pid))!==st.identity)) return false;
  if (e) {
    clearTimeout(timers.get(agent));
    timers.delete(agent);
  }
  stoppingAgents.add(agent);
  // Mark as stopped BEFORE killing: a concurrent exit handler must not rewrite
  // the state or schedule a backoff restart after an explicit stop.
  if (pid || e) {
    try {
      fs.mkdirSync(runDir(agent), { recursive: true });
      fs.writeFileSync(stateFile(agent), JSON.stringify({ agent, state: 'stopped', pid, endedAt: Date.now() }, null, 2));
      if (process.platform !== 'win32') { try { fs.chmodSync(stateFile(agent), 0o600); } catch {} }
    } catch {}
  }
  // Stop by pid even when this call comes from a different CLI process: the
  // pid file is the shared hand-off, leaving no orphaned Kilo tree.
  if (pid && (e || pidAlive(Number(pid)))) { try { killTree(pid); } catch {} }
  if (e) { try { e.child.kill('SIGKILL'); } catch {} }
  entries.delete(agent);
  try { fs.rmSync(pidFile(agent), { force: true }); } catch {}
  return true;
}

function stopAll(agents) {
  const list = agents && agents.length ? agents : AGENT_IDS.slice();
  const res = {};
  for (const a of list) res[a] = stop(a);
  return res;
}

module.exports = { start, stop, stopAll, status, started, parseAccounts, portFor, runDir, pidFile, stateFile, logFile, MAX_RESTARTS, BACKOFF_BASE_MS };
