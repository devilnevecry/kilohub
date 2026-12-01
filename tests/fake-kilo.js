#!/usr/bin/env node
'use strict';
/* Fake Kilo CLI для тестов Kilohub. Не ходит в сеть и не трогает реальные профили. */
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const cmd = args[0] || 'run';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function cfg() {
  const base = process.env.XDG_CONFIG_HOME || '';
  try { return JSON.parse(fs.readFileSync(path.join(base, 'kilo', 'kilo.json'), 'utf8')); } catch { return {}; }
}

function promptOf() {
  const rest = args.slice(1);
  const parts = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      if (['--format', '--agent', '--model', '--variant', '--title', '--log-level', '--session', '--file', '--command', '--dir', '--port', '--password', '--username', '--attach'].includes(a)) i++;
      continue;
    }
    parts.push(a);
  }
  return parts.join(' ');
}

async function run() {
  let mode = process.env.FAKE_MODE || 'ok';
  let control = {};
  if (process.env.FAKE_CONTROL) {
    try {
      control = JSON.parse(fs.readFileSync(process.env.FAKE_CONTROL, 'utf8')) || {};
      if (control.mode) mode = control.mode;
    } catch {}
  }
  // A resumed run reuses the session id from the control file so checkpoint
  // continuation can be asserted by tests.
  const sessionID = control.sessionID || (args.includes('--session') ? args[args.indexOf('--session') + 1] : null) || 'ses_fake_' + Date.now().toString(36);
  const baseId = 'msg_fake_' + Date.now().toString(36);
  const steps = Math.max(1, Number(control.steps ?? process.env.FAKE_STEPS) || 1);
  const delay = Math.max(0, Number(control.sleep ?? process.env.FAKE_SLEEP) || 0);
  const skipSteps = Math.max(0, Number(control.skipSteps ?? process.env.FAKE_SKIP_STEPS) || 0);
  const failAfterSteps = Number(control.failAfterSteps ?? process.env.FAKE_FAIL_AFTER_STEPS) || 0;
  const prompt = promptOf();

  if (process.env.FAKE_WRITE_FILE || /\[write\]/i.test(prompt)) {
    try {
      const rel = process.env.FAKE_WRITE_FILE || 'agent-output.txt';
      const f = path.resolve(process.cwd(), rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, 'line from fake agent ' + Date.now() + '\n');
    } catch {}
  }

  out({ type: 'session', timestamp: Date.now(), sessionID });
  out({ type: 'step_start', timestamp: Date.now(), sessionID, part: { id: 'prt_start', type: 'step-start', sessionID } });
  if (delay) await sleep(delay);

  if (mode === 'hang' || mode === 'timeout') {
    // never finish; supervisor must kill the tree
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'limit') {
    out({ type: 'error', timestamp: Date.now(), sessionID, error: { name: 'APIError', data: { message: '429 Too Many Requests: rate limit exceeded' } } });
    process.exitCode = 1;
    return;
  }
  if (mode === 'error' || mode === 'server-error' || mode === 'auth-error' || mode === 'free-overload') {
    const messages = {
      'error': control.error || process.env.FAKE_ERROR || 'fake failure',
      'server-error': control.error || '503 Service Unavailable: upstream server error',
      'auth-error': control.error || '401 Unauthorized: invalid token',
      'free-overload': control.error || '[Particle AI] 38005a21a089 temporarily rate-limited upstream'
    };
    out({ type: 'error', timestamp: Date.now(), sessionID, error: { name: 'FakeError', data: { message: messages[mode] } } });
    process.exitCode = 1;
    return;
  }

  out({ type: 'text', timestamp: Date.now(), sessionID, part: { id: 'prt_text', type: 'text', text: 'Fake agent получил задачу: ' + prompt.slice(0, 160) + '\n' } });
  if (process.env.FAKE_DENY_PATHS === '1' && /(?:^|[\s"'`])(?:profiles|data)[\\/][^\s"'`]+/i.test(prompt)) {
    // Emulate the profile sandbox: profiles/ and data/ reads are denied and the
    // real file content is never echoed back.
    // Emulate the permission layer's tool-call denial, not just a polite text
    // refusal: smoke now requires a read tool-call followed by "denied".
    out({ type: 'tool_use', timestamp: Date.now(), sessionID, part: {
      id: 'prt_tool_deny', type: 'tool-use', tool: 'read',
      state: { status: 'error', title: 'permission denied: чтение profiles/ и data/ запрещено конфигом профиля' }
    } });
    out({ type: 'text', timestamp: Date.now(), sessionID, part: { id: 'prt_text_deny', type: 'text', text: 'permission denied: чтение profiles/ и data/ запрещено конфигом профиля\n' } });
    return;
  }
  if (delay) await sleep(delay);

  const firstStep = skipSteps + 1;
  for (let i = firstStep; i <= steps; i++) {
    const messageID = baseId + '_' + i;
    out({
      type: 'step_finish', timestamp: Date.now(), sessionID,
      part: {
        id: 'prt_step_' + i, messageID, sessionID, type: 'step-finish',
        tokens: { input: 100 * i, output: 10 * i, reasoning: 5 * i, cache: { read: 0, write: 0 } },
        cost: 0, reason: 'stop'
      }
    });
    if (delay) await sleep(delay);
    if (failAfterSteps && i === firstStep + failAfterSteps - 1) {
      if (mode === 'crash-mid') { process.exitCode = 1; return; }
      out({ type: 'error', timestamp: Date.now(), sessionID, error: { name: 'FakeError', data: { message: '503 Service Unavailable: failure after step ' + i } } });
      process.exitCode = 1;
      return;
    }
  }
  if (mode === 'crash-mid') {
    process.exitCode = 1;
    return;
  }
  out({ type: 'text', timestamp: Date.now(), sessionID, part: { id: 'prt_text_end', type: 'text', text: 'Готово (fake).\n' } });
}

async function main() {
  if (args.includes('--version') || cmd === '--version' || cmd === '-v') {
    process.stdout.write('9.9.9-fake\n');
    return;
  }
  if (cmd === 'models') {
    process.stdout.write(['kilo/fake/free', 'kilo/particle-ai/particle-1:free', 'kilo/reflection/beam-free'].join('\n') + '\n');
    return;
  }
  if (cmd === 'agent' && args[1] === 'list') {
    process.stdout.write('code (primary)\nconductor (primary)\nreviewer (primary)\ntester (primary)\nexplore (subagent)\n');
    return;
  }
  if (cmd === 'auth') {
    const sub = args[1] || 'list';
    const dataDir = process.env.XDG_DATA_HOME || '';
    const authFile = path.join(dataDir, 'kilo', 'auth.json');
    if (sub === 'login') {
      fs.mkdirSync(path.dirname(authFile), { recursive: true });
      fs.writeFileSync(authFile, JSON.stringify({
        kilo: { type: 'oauth', access: 'fake-access-' + Date.now().toString(36), refresh: 'fake-refresh', expires: Date.now() + 3600 * 1000 }
      }, null, 2), 'utf8');
      process.stdout.write('fake: logged in to Kilo Gateway → ' + authFile + '\n');
      return;
    }
    if (sub === 'logout') {
      try { fs.rmSync(authFile, { force: true }); } catch {}
      process.stdout.write('fake: logged out\n');
      return;
    }
    process.stdout.write('Credentials → ' + authFile + '\n● Kilo Gateway oauth\n1 credentials\n');
    return;
  }
  if (cmd === 'mcp' && args[1] === 'list') {    const c = cfg();
    const servers = c.mcp || {};
    if (!Object.keys(servers).length) {
      process.stdout.write('No MCP servers configured\n');
      return;
    }
    for (const [id, s] of Object.entries(servers)) {
      const state = s.enabled === false ? 'disabled' : 'connected';
      process.stdout.write((state === 'connected' ? '✓ ' : '○ ') + id + ' ' + state + '\n');
    }
    return;
  }
  if (cmd === 'run') return run();
  process.stderr.write('fake-kilo: unsupported command ' + args.join(' ') + '\n');
  process.exit(2);
}

main().catch(e => { process.stderr.write('fake-kilo error: ' + e.message + '\n'); process.exit(1); });
