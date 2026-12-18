#!/usr/bin/env node
'use strict';
/* Install kilo / kilo1..kiloN shims into the user PATH. No server needed.
 * N comes from data/accounts.json (set by `node bin/install.js`). */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { AGENT_IDS, MAX_ACCOUNTS } = require('../core/paths');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'bin', 'kilo.js');
const WIN = process.platform === 'win32';

function targetDir() {
  if (process.env.NK_CLI_TARGET) return path.resolve(process.env.NK_CLI_TARGET);
  return WIN
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Kilohub', 'bin')
    : path.join(os.homedir(), '.local', 'bin');
}

function updatePath(target) {
  if (process.env.NK_NO_PATH_UPDATE === '1') return 'skip';
  if (WIN) {
    try {
      // Update the persistent user PATH via the registry (setx truncates long values).
      const ps = "$p='" + target + "';$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true);" +
        "$v=[string]$k.GetValue('Path');if (($v -split ';') -notcontains $p) {" +
        "$k.SetValue('Path', ($p + ';' + $v), [Microsoft.Win32.RegistryValueKind]::ExpandString)}";
      execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
      return 'updated';
    } catch (e) {
      return 'manual: ' + e.message;
    }
  }
  const shell = process.env.SHELL || '';
  const rc = path.join(os.homedir(), shell.includes('zsh') ? '.zshrc' : shell.includes('fish') ? '.config/fish/config.fish' : '.profile');
  const line = shell.includes('fish')
    ? '\nset -gx PATH "' + target + '" $PATH\n'
    : '\nexport PATH="' + target + ':$PATH"\n';
  let txt = '';
  try { txt = fs.readFileSync(rc, 'utf8'); } catch { /* create */ }
  if (txt.includes(target)) return 'already';
  try {
    fs.mkdirSync(path.dirname(rc), { recursive: true });
    fs.appendFileSync(rc, line);
    return 'updated';
  } catch (e) {
    return 'manual: ' + e.message;
  }
}

function shimBody(name) {
  const script = name === 'nk' ? path.join(ROOT, 'bin', 'nk.js') : SCRIPT;
  const suffix = name.startsWith('kilo') && name.length > 4 ? ' ' + name.slice(4) : '';
  return WIN
    ? '@echo off\r\nnode "' + script + '"' + suffix + ' %*\r\n'
    : '#!/bin/sh\nexec node "' + script + '"' + suffix + ' "$@"\n';
}

function ownedShim(file, name) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const body = shimBody(name);
  return stat?.isFile() && stat.size === Buffer.byteLength(body) && fs.readFileSync(file, 'utf8') === body;
}

function installCli(opts) {
  const options = opts || {};
  const target = options.target || targetDir();
  fs.mkdirSync(target, { recursive: true });

  const ids = options.ids || (options.count ? Array.from({ length: options.count }, (_, i) => 'account' + (i + 1)) : AGENT_IDS);
  const names = ['nk', 'kilo'].concat(ids.map((_, i) => 'kilo' + (i + 1)));
  for (const name of names) {
    const file = path.join(target, name + (WIN ? '.bat' : ''));
    const body = shimBody(name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) {
      if (!ownedShim(file, name)) console.warn('Сохранена сторонняя команда: ' + file);
      else if (!WIN) fs.chmodSync(file, 0o755);
      continue;
    }
    fs.writeFileSync(file, body, { flag: 'wx' });
    if (!WIN) fs.chmodSync(file, 0o755);
    if (!options.quiet) console.log('  установлен: ' + file);
  }

  // Remove shims for accounts that no longer exist, so `kilo7` cannot point at
  // a profile that the panel does not manage.
  for (let i = ids.length + 1; i <= MAX_ACCOUNTS; i++) {
    const stale = path.join(target, 'kilo' + i + (WIN ? '.bat' : ''));
    try { if (ownedShim(stale, 'kilo' + i)) fs.rmSync(stale, { force: true }); } catch { /* best effort */ }
  }

  const pathState = updatePath(target);
  if (!options.quiet) {
    if (pathState === 'updated') console.log('  PATH обновлён: ' + target + ' (открой новый терминал)');
    else if (pathState === 'already') console.log('  PATH уже содержит: ' + target);
    else if (pathState.startsWith('manual')) console.log('  Добавь в PATH вручную: ' + target + ' (' + pathState.slice(8) + ')');
  }
  return { target, names, pathState };
}

// Uninstall helper: remove every Kilohub shim from the target dir.
function removeCliShims(opts) {
  const options = opts || {};
  const target = options.target || targetDir();
  const removed = [];
  const names = ['nk', 'kilo'];
  for (let i = 1; i <= MAX_ACCOUNTS; i++) names.push('kilo' + i);
  for (const name of names) {
    const file = path.join(target, name + (WIN ? '.bat' : ''));
    try { if (ownedShim(file, name)) { fs.rmSync(file, { force: true }); removed.push(file); } } catch { /* best effort */ }
  }
  return { target, removed };
}

if (require.main === module) {
  try {
    const r = installCli();
    console.log('Готово: nk, kilo (выбор аккаунта), ' + AGENT_IDS.map(a => 'kilo' + a.slice(-1)).join(', '));
    if (r.pathState.startsWith('manual')) process.exitCode = 0;
  } catch (e) {
    console.error('Не удалось установить ярлыки: ' + e.message);
    process.exit(1);
  }
}

module.exports = { installCli, removeCliShims, targetDir };
