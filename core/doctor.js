'use strict';
/*
 * Doctor: read-only diagnostics + one-shot repair for a Kilohub install.
 * Used by `nk doctor` / `nk repair`, the panel settings modal and
 * GET /api/doctor + POST /api/repair. Repair never touches auth.json
 * contents: it recreates profile dirs, git identity, kilo.json configs,
 * kilo.db path repairs and PATH shims — exactly the pieces that break when
 * the project folder is moved or a shim is deleted.
 */
const fs = require('fs');
const path = require('path');
const {
  DIRS, AGENT_IDS, CODE_ROOT, profilePaths, ensureDirs, ensureProfile,
  writeGitConfig, findKiloBin, hasAuth
} = require('./paths');

function shimTarget() {
  try { return require('../bin/install-cli').targetDir(); } catch { return null; }
}

function diagnose() {
  const checks = [];
  const add = (name, level, detail) => checks.push({ name, level, detail: detail || '' });

  const major = Number((process.versions.node || '0').split('.')[0]);
  add('Node.js >= 22', major >= 22 ? 'ok' : 'bad', 'v' + process.versions.node);

  try {
    const kilo = findKiloBin();
    add('Kilo CLI', 'ok', (kilo.version || 'found') + ' · ' + kilo.script + (kilo.fake ? ' (fake)' : ''));
  } catch (e) {
    add('Kilo CLI', 'bad', e.message);
  }

  add('Accounts', 'ok', String(AGENT_IDS.length) + ' (' + AGENT_IDS.join(', ') + ')');

  for (const id of AGENT_IDS) {
    const p = profilePaths(id);
    if (!fs.existsSync(p.base)) { add(id + ': profile', 'bad', 'directory missing ' + p.base); continue; }
    add(id + ': profile', 'ok', p.base);
    add(id + ': authentication', hasAuth(id) ? 'ok' : 'warn', hasAuth(id) ? 'token present' : 'missing token — sign in (kilo auth login)');
    add(id + ': kilo.json', fs.existsSync(p.kiloConfig) ? 'ok' : 'warn', fs.existsSync(p.kiloConfig) ? p.kiloConfig : 'missing — run repair or sync');
    add(id + ': gitconfig', fs.existsSync(p.gitconfig) ? 'ok' : 'warn', fs.existsSync(p.gitconfig) ? 'ok' : 'no');
    const active = require('./util').readJson(path.join(DIRS.active,id+'.json'),null);
    if (active && require('./proc').pidAlive(Number(active.pid)) && (!active.identity || !require('./proc').processIdentity(Number(active.pid)))) add(id+': previous process','warn','Inspect PID '+active.pid+' before restarting Kilohub.');
    add(id + ': kilo.db', fs.existsSync(p.db) ? 'ok' : 'warn', fs.existsSync(p.db) ? 'ok' : 'missing (created on first launch Kilo)');
  }

  const target = shimTarget();
  if (target) {
    const script = path.join(CODE_ROOT, 'bin', 'kilo.js');
    const names = ['kilo'].concat(AGENT_IDS.map((_, i) => 'kilo' + (i + 1)));
    for (const name of names) {
      const file = path.join(target, name + (process.platform === 'win32' ? '.bat' : ''));
      let ok = false;
      try { ok = fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(script); } catch { ok = false; }
      add('Shim ' + name, ok ? 'ok' : 'warn', ok ? file : 'missing or incorrect — run repair');
    }
  }

  const tokenFile = path.join(DIRS.data, 'hub.token');
  add('hub.token', fs.existsSync(tokenFile) ? 'ok' : 'warn', fs.existsSync(tokenFile) ? 'present (0600)' : 'created at startup');

  const lockFile = path.join(DIRS.data, 'server.lock');
  if (fs.existsSync(lockFile)) {
    let alive = false;
    let pid = null;
    try {
      pid = Number(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid);
      if (pid) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
    } catch { /* stale */ }
    if (pid === process.pid) add('server.lock', 'ok', 'this process (pid ' + pid + ')');
    else if (alive) add('server.lock', 'warn', 'dashboard already running (pid ' + pid + ')');
    else add('server.lock', 'warn', 'stale lock — next launch will reclaim');
  } else {
    add('server.lock', 'ok', 'missing (dashboard offline or starting)');
  }

  const bad = checks.filter(c => c.level === 'bad').length;
  const warn = checks.filter(c => c.level === 'warn').length;
  return { ok: bad === 0, bad, warn, checks, accounts: AGENT_IDS.length, at: Date.now() };
}

function repair() {
  const actions = [];
  ensureDirs();
  actions.push('runtime-directories checked: ' + DIRS.home);

  for (const id of AGENT_IDS) {
    ensureProfile(id);
    writeGitConfig(id);
    actions.push(id + ': profile and git-identity restored');
  }

  try {
    const config = require('./config');
    for (const id of AGENT_IDS) {
      try { config.syncAgent(id); actions.push(id + ': kilo.json and AGENTS.md synced'); }
      catch (e) { actions.push(id + ': ERROR sync — ' + e.message); }
    }
  } catch (e) {
    actions.push('sync configuration skipped: ' + e.message);
  }

  try {
    const kiloDb = require('./kilo-db');
    const repaired = kiloDb.repairProfiles(AGENT_IDS.slice());
    const fixed = Object.entries(repaired || {}).filter(([, v]) => v && (v.repaired || v.changed)).map(([k]) => k);
    actions.push('kilo.db: paths repaired for: ' + (fixed.length ? fixed.join(', ') : '— (nothing to repair)'));
  } catch (e) {
    actions.push('kilo.db repair skipped: ' + e.message);
  }

  // Shims point at the real user PATH dir; never rewrite them from the
  // fake-kilo test harness (it shares the developer machine).
  if (process.env.NK_FAKE_KILO === '1' && !process.env.NK_CLI_TARGET) {
    actions.push('shims kilo/kiloN skipped (test fake-mode)');
  } else {
    try {
      const { installCli } = require('../bin/install-cli');
      const r = installCli({ quiet: true, count: AGENT_IDS.length });
      actions.push('shims installed: ' + r.target + ' (' + r.names.join(', ') + ')');
    } catch (e) {
      actions.push('shims missing: ' + e.message);
    }
  }

  return { ok: true, actions, diagnose: diagnose() };
}

module.exports = { diagnose, repair };
