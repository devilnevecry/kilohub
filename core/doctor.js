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
    add('Kilo CLI', 'ok', (kilo.version || 'найден') + ' · ' + kilo.script + (kilo.fake ? ' (fake)' : ''));
  } catch (e) {
    add('Kilo CLI', 'bad', e.message);
  }

  add('Аккаунтов', 'ok', String(AGENT_IDS.length) + ' (' + AGENT_IDS.join(', ') + ')');

  for (const id of AGENT_IDS) {
    const p = profilePaths(id);
    if (!fs.existsSync(p.base)) { add(id + ': профиль', 'bad', 'нет папки ' + p.base); continue; }
    add(id + ': профиль', 'ok', p.base);
    add(id + ': авторизация', hasAuth(id) ? 'ok' : 'warn', hasAuth(id) ? 'токен есть' : 'нет токена — нужен вход (kilo auth login)');
    add(id + ': kilo.json', fs.existsSync(p.kiloConfig) ? 'ok' : 'warn', fs.existsSync(p.kiloConfig) ? p.kiloConfig : 'нет — запусти repair или sync');
    add(id + ': gitconfig', fs.existsSync(p.gitconfig) ? 'ok' : 'warn', fs.existsSync(p.gitconfig) ? 'ok' : 'нет');
    add(id + ': kilo.db', fs.existsSync(p.db) ? 'ok' : 'warn', fs.existsSync(p.db) ? 'ok' : 'нет (создастся при первом запуске Kilo)');
  }

  const target = shimTarget();
  if (target) {
    const script = path.join(CODE_ROOT, 'bin', 'kilo.js');
    const names = ['kilo'].concat(AGENT_IDS.map((_, i) => 'kilo' + (i + 1)));
    for (const name of names) {
      const file = path.join(target, name + (process.platform === 'win32' ? '.bat' : ''));
      let ok = false;
      try { ok = fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(script); } catch { ok = false; }
      add('Шимм ' + name, ok ? 'ok' : 'warn', ok ? file : 'нет или указывает не сюда — запусти repair');
    }
  }

  const tokenFile = path.join(DIRS.data, 'hub.token');
  add('hub.token', fs.existsSync(tokenFile) ? 'ok' : 'warn', fs.existsSync(tokenFile) ? 'есть (0600)' : 'создастся при старте пульта');

  const lockFile = path.join(DIRS.data, 'server.lock');
  if (fs.existsSync(lockFile)) {
    let alive = false;
    let pid = null;
    try {
      pid = Number(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid);
      if (pid) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
    } catch { /* stale */ }
    if (pid === process.pid) add('server.lock', 'ok', 'этот процесс (pid ' + pid + ')');
    else if (alive) add('server.lock', 'warn', 'панель уже запущена (pid ' + pid + ')');
    else add('server.lock', 'warn', 'устаревший lock — следующий запуск перехватит');
  } else {
    add('server.lock', 'ok', 'нет (панель не запущена или ещё не стартовала)');
  }

  const bad = checks.filter(c => c.level === 'bad').length;
  const warn = checks.filter(c => c.level === 'warn').length;
  return { ok: bad === 0, bad, warn, checks, accounts: AGENT_IDS.length, at: Date.now() };
}

function repair() {
  const actions = [];
  ensureDirs();
  actions.push('runtime-директории проверены: ' + DIRS.home);

  for (const id of AGENT_IDS) {
    ensureProfile(id);
    writeGitConfig(id);
    actions.push(id + ': профиль и git-идентичность восстановлены');
  }

  try {
    const config = require('./config');
    for (const id of AGENT_IDS) {
      try { config.syncAgent(id); actions.push(id + ': kilo.json и AGENTS.md синхронизированы'); }
      catch (e) { actions.push(id + ': ОШИБКА sync — ' + e.message); }
    }
  } catch (e) {
    actions.push('sync конфигов пропущен: ' + e.message);
  }

  try {
    const kiloDb = require('./kilo-db');
    const repaired = kiloDb.repairProfiles(AGENT_IDS.slice());
    const fixed = Object.entries(repaired || {}).filter(([, v]) => v && (v.repaired || v.changed)).map(([k]) => k);
    actions.push('kilo.db: пути отремонтированы для: ' + (fixed.length ? fixed.join(', ') : '— (чинить нечего)'));
  } catch (e) {
    actions.push('kilo.db repair пропущен: ' + e.message);
  }

  // Shims point at the real user PATH dir; never rewrite them from the
  // fake-kilo test harness (it shares the developer machine).
  if (process.env.NK_FAKE_KILO === '1' && !process.env.NK_CLI_TARGET) {
    actions.push('шиммы kilo/kiloN пропущены (тестовый fake-режим)');
  } else {
    try {
      const { installCli } = require('../bin/install-cli');
      const r = installCli({ quiet: true, count: AGENT_IDS.length });
      actions.push('шиммы установлены: ' + r.target + ' (' + r.names.join(', ') + ')');
    } catch (e) {
      actions.push('шиммы не установлены: ' + e.message);
    }
  }

  return { ok: true, actions, diagnose: diagnose() };
}

module.exports = { diagnose, repair };
