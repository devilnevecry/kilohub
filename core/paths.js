'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ensureDir, writeJson } = require('./util');

const CODE_ROOT = path.resolve(__dirname, '..');
const HOME_DIR = process.env.NK_HOME ? path.resolve(process.env.NK_HOME) : CODE_ROOT;

const DIRS = {
  home: HOME_DIR,
  data: path.join(HOME_DIR, 'data'),
  profiles: path.join(HOME_DIR, 'profiles'),
  worktrees: path.join(HOME_DIR, 'worktrees'),
  projects: path.join(HOME_DIR, 'projects'),
  logs: path.join(HOME_DIR, 'data', 'logs'),
  taskLogs: path.join(HOME_DIR, 'data', 'logs', 'tasks'),
  tasks: path.join(HOME_DIR, 'data', 'tasks'),
  usage: path.join(HOME_DIR, 'data', 'usage'),
  active: path.join(HOME_DIR, 'data', 'active'),
  terminal: path.join(HOME_DIR, 'data', 'terminal'),
  gitTest: path.join(HOME_DIR, 'data', 'git-test'),
  web: path.join(CODE_ROOT, 'web'),
  presets: path.join(CODE_ROOT, 'presets'),
  mcp: path.join(CODE_ROOT, 'mcp'),
  tests: path.join(CODE_ROOT, 'tests')
};

function ensureDirs() {
  for (const d of Object.values(DIRS)) ensureDir(d);
  // POSIX: sensitive runtime directories are owner-only (700); secret files 600.
  if (process.platform !== 'win32') {
    for (const d of [DIRS.data, DIRS.logs, DIRS.taskLogs, DIRS.tasks, DIRS.usage, DIRS.active, DIRS.terminal, DIRS.gitTest]) {
      try { fs.chmodSync(d, 0o700); } catch { /* best effort */ }
    }
  }
}

// How many isolated accounts the panel manages. The count is decided once by
// `node bin/install.js` (stored in data/accounts.json) and can be overridden
// with NK_ACCOUNTS for tests or temporary runs. Kept in the single-digit range
// so the panel survives without changing its 1..9 keyboard shortcuts.
const DEFAULT_ACCOUNT_COUNT = 5;
const MAX_ACCOUNTS = 9;
const ACCOUNTS_FILE = path.join(HOME_DIR, 'data', 'accounts.json');

function clampAccountCount(n) {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v) || v < 1) return null;
  return Math.min(MAX_ACCOUNTS, v);
}

function readAccountCount() {
  const fromEnv = clampAccountCount(process.env.NK_ACCOUNTS);
  if (fromEnv) return fromEnv;
  try {
    const saved = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    const n = clampAccountCount(saved && saved.count);
    if (n) return n;
  } catch { /* not installed yet */ }
  // Older copies have no accounts.json: infer the count from existing profiles.
  let max = 0;
  try {
    for (const name of fs.readdirSync(DIRS.profiles)) {
      const m = /^account(\d+)$/.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch { /* fresh clone */ }
  return max ? clampAccountCount(max) : DEFAULT_ACCOUNT_COUNT;
}

const ACCOUNT_COUNT = readAccountCount();
const AGENT_IDS = Array.from({ length: ACCOUNT_COUNT }, (_, i) => 'account' + (i + 1));

function accountId(n) {
  const v = clampAccountCount(n);
  return v && v <= AGENT_IDS.length ? 'account' + v : null;
}

// Change the account count at runtime (profile removal). AGENT_IDS is mutated
// in place — every module destructured the same array reference at require
// time, so loops over AGENT_IDS observe the new length without a restart.
function setAccountCount(n) {
  const v = clampAccountCount(n);
  if (!v) return null;
  AGENT_IDS.length = 0;
  for (let i = 1; i <= v; i++) AGENT_IDS.push('account' + i);
  try { writeJson(ACCOUNTS_FILE, { version: 1, count: v }); } catch { /* best effort */ }
  return AGENT_IDS.slice();
}

function accountNumber(id) {
  const m = /^account(\d+)$/.exec(String(id || ''));
  return m ? Number(m[1]) : null;
}

function isAgentId(id) { return AGENT_IDS.indexOf(id) !== -1; }

function profileDir(id) { return path.join(DIRS.profiles, id); }
function profilePaths(id) {
  const base = profileDir(id);
  return {
    base,
    config: path.join(base, 'config'),
    data: path.join(base, 'data'),
    state: path.join(base, 'state'),
    cache: path.join(base, 'cache'),
    kiloConfig: path.join(base, 'config', 'kilo', 'kilo.json'),
    kiloConfigDir: path.join(base, 'config', 'kilo'),
    auth: path.join(base, 'data', 'kilo', 'auth.json'),
    db: path.join(base, 'data', 'kilo', 'kilo.db'),
    gitconfig: path.join(base, 'gitconfig')
  };
}

let kiloCache = null;

function findKiloBin() {
  if (process.env.NK_FAKE_KILO === '1') {
    const script = path.join(DIRS.tests, 'fake-kilo.js');
    if (!fs.existsSync(script)) throw new Error('Fake Kilo not found: ' + script);
    return { node: process.execPath, script, fake: true, version: 'fake' };
  }
  if (kiloCache && fs.existsSync(kiloCache.script)) return kiloCache;
  const candidates = [];
  if (process.env.KILO_CLI_BIN) candidates.push(process.env.KILO_CLI_BIN);
  const home = os.homedir();
  if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@kilocode', 'cli', 'bin', 'kilo'));
  } else if (process.platform === 'darwin') {
    candidates.push(path.join(home, 'Library', 'Application Support', 'npm', 'node_modules', '@kilocode', 'cli', 'bin', 'kilo'));
  } else {
    candidates.push(path.join(home, '.npm-global', 'lib', 'node_modules', '@kilocode', 'cli', 'bin', 'kilo'));
    candidates.push('/usr/lib/node_modules/@kilocode/cli/bin/kilo');
    candidates.push('/usr/local/lib/node_modules/@kilocode/cli/bin/kilo');
  }
  const script = candidates.find(c => c && fs.statSync(c, { throwIfNoEntry: false })?.isFile());
  if (script) {
    kiloCache = { node: process.execPath, script, fake: false, version: detectKiloVersion(script) };
    return kiloCache;
  }
  try {
    const inv=require('./proc').npmInvocation('npm',['root','-g']);
    const root = execFileSync(inv.file, inv.args,
      { encoding: 'utf8', timeout: 15000, windowsHide: true }).trim().split(/\r?\n/).pop();
    if (root) candidates.push(path.join(root, '@kilocode', 'cli', 'bin', 'kilo'));
  } catch { /* npm may be unavailable */ }
  // Unix-style PATH lookup (where.exe on Windows is handled by npm root above).
  try {
    const bin = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(bin, ['kilo'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim();
      if (!p) continue;
      candidates.push(path.join(path.dirname(p), 'node_modules', '@kilocode', 'cli', 'bin', 'kilo'));
    }
  } catch { /* not in PATH */ }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      kiloCache = { node: process.execPath, script: c, fake: false, version: detectKiloVersion(c) };
      return kiloCache;
    }
  }
  throw new Error(
    'Kilo CLI not found. Install it (npm i -g @kilocode/cli) or set KILO_CLI_BIN=' +
    path.join('<path>', 'to', '@kilocode', 'cli', 'bin', 'kilo')
  );
}

function detectKiloVersion(script) {
  // npm installs ship the version next to bin/kilo. Avoid booting the CLI
  // synchronously on the first dashboard request just to print a version.
  try {
    const manifest = path.resolve(path.dirname(fs.realpathSync(script)), '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (pkg.name === '@kilocode/cli' && typeof pkg.version === 'string') return pkg.version;
  } catch { /* standalone entry point, use the CLI below */ }
  try {
    const out = execFileSync(process.execPath, [script, '--version'], { encoding: 'utf8', timeout: 20000, env:{...process.env,KILO_TELEMETRY_LEVEL:'off'} });
    return (out.match(/\d+\.\d+\.\d+/) || [''])[0];
  } catch { return ''; }
}

function authToken(id) {
  const p = profilePaths(id).auth;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const k = j.kilo || j['kilo-gateway'] || Object.values(j)[0];
    return k && (k.access || k.key || k.token) || null;
  } catch { return null; }
}

function hasAuth(id) {
  const p = profilePaths(id).auth;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const k = j.kilo || Object.values(j)[0];
    return !!(k && (k.access || k.refresh));
  } catch { return false; }
}

function writeGitConfig(id) {
  const p = profilePaths(id);
  ensureDir(p.base);
  const name = 'Kilo ' + id;
  const email = id + '@kilohub.local';
  const text = [
    '[user]',
    '\tname = ' + name,
    '\temail = ' + email,
    '[credential]',
    '\thelper = manager',
    '[core]',
    '\tautocrlf = ' + (process.platform === 'win32' ? 'true' : 'input'),
    '\tquotepath = false',
    '[init]',
    '\tdefaultBranch = main',
    '[pull]',
    '\trebase = false',
    ''
  ].join('\n');
  fs.writeFileSync(p.gitconfig, text, 'utf8');
  return { name, email };
}

function agentEnv(id, opts) {
  const p = profilePaths(id);
  ensureDir(p.config); ensureDir(p.data); ensureDir(p.state); ensureDir(p.cache);
  const git = writeGitConfig(id);
  const env = {
    ...process.env,
    // An empty managed project must never discover the dashboard repository.
    GIT_CEILING_DIRECTORIES: [DIRS.projects, DIRS.worktrees, process.env.GIT_CEILING_DIRECTORIES]
      .filter(Boolean).join(path.delimiter),
    KILO_PROFILE: id,
    KILO_TELEMETRY_LEVEL: process.env.KILO_TELEMETRY_LEVEL || 'off',
    NK_PROJECT: path.resolve((opts && opts.project) || process.cwd()),
    XDG_CONFIG_HOME: p.config,
    XDG_DATA_HOME: p.data,
    XDG_STATE_HOME: p.state,
    XDG_CACHE_HOME: p.cache,
    GIT_CONFIG_GLOBAL: p.gitconfig,
    GIT_AUTHOR_NAME: git.name,
    GIT_AUTHOR_EMAIL: git.email,
    GIT_COMMITTER_NAME: git.name,
    GIT_COMMITTER_EMAIL: git.email
  };
  if (opts && opts.noColor) { env.NO_COLOR = '1'; env.FORCE_COLOR = '0'; }
  // Notification credentials and provider-store master key belong to the panel, not to agent processes.
  for (const key of Object.keys(env)) {
    if (/^(TG_|TELEGRAM_)/i.test(key) || key === 'NK_MASTER_KEY_FILE' || key === 'KILO_HUB_HOME') delete env[key];
  }
  delete env.NK_FAKE_KILO;
  if (process.env.NK_FAKE_KILO === '1') env.NK_FAKE_KILO = '1';
  return env;
}

function ensureProfile(id) {
  const p = profilePaths(id);
  for (const d of [p.config, p.data, p.state, p.cache]) ensureDir(d);
  if (!fs.existsSync(p.gitconfig)) writeGitConfig(id);
  return p;
}

module.exports = {
  CODE_ROOT, HOME_DIR, DIRS, AGENT_IDS, ACCOUNT_COUNT, MAX_ACCOUNTS,
  DEFAULT_ACCOUNT_COUNT, ACCOUNTS_FILE, accountId, accountNumber, isAgentId, setAccountCount,
  ensureDirs, profileDir, profilePaths, ensureProfile,
  findKiloBin, authToken, hasAuth, writeGitConfig, agentEnv
};
