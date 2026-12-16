'use strict';
/* Изолированный сервер для Playwright-тестов: fake-kilo + временный HOME.
 * Реальный HOME пользователя и реальные профили Kilo NEVER не трогаются. */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOME = path.join(ROOT, 'data', '_ui-test-home');
const PORT = 4900 + (process.pid % 80);

let proc = null;
let base = '';
let token = '';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function start(opts) {
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(HOME, { recursive: true });
  const providers = !!(opts && opts.providers);
  const env = {
    ...process.env,
    NK_HOME: HOME,
    NK_ENABLE_PROVIDERS: providers ? '1' : '0',
    NK_FAKE_KILO: '1',
    NK_FAKE_MODELS: '1',
    NK_NO_TERMINAL: '1',
    NK_QUIET: '1',
    NK_PORT: String(PORT),
    TG_API_BASE: 'http://127.0.0.1:9', // no real Telegram calls
    KILO_HUB_HOME: path.join(HOME, 'no-kilo-hub'),
    FAKE_CONTROL: path.join(HOME, 'data', 'fake-control.json')
  };
  fs.mkdirSync(path.join(HOME, 'data'), { recursive: true });
  const control = path.join(HOME, 'data', 'fake-control.json');
  if (!fs.existsSync(control)) fs.writeFileSync(control, JSON.stringify({ mode: 'ok' }), 'utf8');
  proc = spawn(process.execPath, [path.join(ROOT, 'core', 'server.js')], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  proc.stdout.on('data', d => { logs += d; });
  proc.stderr.on('data', d => { logs += d; });
  base = 'http://127.0.0.1:' + PORT;
  for (let i = 0; i < 300; i++) {
    try {
      const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(3000) });
      if (r.ok) break;
    } catch {}
    await sleep(200);
  }
  const tokenFile = path.join(HOME, 'data', 'hub.token');
  if (!fs.existsSync(tokenFile)) throw new Error('Тестовый сервер не стартовал за 60с: ' + logs.slice(-1000));
  token = fs.readFileSync(tokenFile, 'utf8').trim();
  return { base, token, home: HOME };
}

async function stop() {
  if (!proc) return;
  try { await fetch(base + '/api/shutdown', { method: 'POST', headers: { 'X-NK-Token': token, 'Content-Type': 'application/json' }, body: '{}' }); } catch {}
  await sleep(300);
  try { proc.kill('SIGTERM'); } catch {}
  proc = null;
}

function setControl(mode) {
  fs.mkdirSync(path.join(HOME, 'data'), { recursive: true });
  fs.writeFileSync(path.join(HOME, 'data', 'fake-control.json'), JSON.stringify({ mode }), 'utf8');
}

module.exports = { start, stop, setControl, HOME, getToken: () => token, getBase: () => base };
