'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DIRS, profilePaths, agentEnv, findKiloBin, ensureProfile } = require('./paths');
const { ensureDir } = require('./util');
const S = require('./state');
const log = require('./log');

function psq(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }
const IS_WIN = process.platform === 'win32';

function shEnvLines(agent) {
  const p = profilePaths(agent);
  const env = agentEnv(agent);
  return [
    'export KILO_PROFILE=' + shq(agent),
    'export XDG_CONFIG_HOME=' + shq(p.config),
    'export XDG_DATA_HOME=' + shq(p.data),
    'export XDG_STATE_HOME=' + shq(p.state),
    'export XDG_CACHE_HOME=' + shq(p.cache),
    'export GIT_CEILING_DIRECTORIES=' + shq(env.GIT_CEILING_DIRECTORIES),
    'export GIT_CONFIG_GLOBAL=' + shq(p.gitconfig),
    'export GIT_AUTHOR_NAME=' + shq(env.GIT_AUTHOR_NAME),
    'export GIT_AUTHOR_EMAIL=' + shq(env.GIT_AUTHOR_EMAIL),
    'export GIT_COMMITTER_NAME=' + shq(env.GIT_COMMITTER_NAME),
    'export GIT_COMMITTER_EMAIL=' + shq(env.GIT_COMMITTER_EMAIL)
  ];
}

function profileEnvLines(agent) {
  const p = profilePaths(agent);
  const env = agentEnv(agent);
  return [
    '$env:KILO_PROFILE = ' + psq(agent),
    '$env:XDG_CONFIG_HOME = ' + psq(p.config),
    '$env:XDG_DATA_HOME = ' + psq(p.data),
    '$env:XDG_STATE_HOME = ' + psq(p.state),
    '$env:XDG_CACHE_HOME = ' + psq(p.cache),
    '$env:GIT_CEILING_DIRECTORIES = ' + psq(env.GIT_CEILING_DIRECTORIES),
    '$env:GIT_CONFIG_GLOBAL = ' + psq(p.gitconfig),
    '$env:GIT_AUTHOR_NAME = ' + psq(env.GIT_AUTHOR_NAME),
    '$env:GIT_AUTHOR_EMAIL = ' + psq(env.GIT_AUTHOR_EMAIL),
    '$env:GIT_COMMITTER_NAME = ' + psq(env.GIT_COMMITTER_NAME),
    '$env:GIT_COMMITTER_EMAIL = ' + psq(env.GIT_COMMITTER_EMAIL)
  ];
}

function buildScript(agent, opts) {
  ensureProfile(agent);
  const a = S.agent(agent);
  const bin = findKiloBin();
  const project = (opts && opts.project) || (opts && opts.task && opts.task.worktreeDir) || a.project;
  ensureDir(project);
  const selected = (opts && opts.role) || a.role;
  const role = ['architect', 'reviewer'].includes(selected) ? 'plan' : 'code';
  const model = (opts && opts.model) || a.model || null;
  const lines = [
    '# Kilohub — profile ' + agent + ' (generated automatically)',
    '$Host.UI.RawUI.WindowTitle = ' + psq('Kilo · ' + agent + ' · ' + path.basename(project)),
    ...profileEnvLines(agent),
    'Set-Location -LiteralPath ' + psq(project),
    'Write-Host ' + psq('Kilohub · ' + agent + ' · ' + path.basename(project)) + ' -ForegroundColor Cyan',
    'Write-Host ' + psq('Isolated profile. Exit — /exit or Ctrl+C.') + ' -ForegroundColor DarkGray',
    ''
  ];
  const args = ['&', psq(process.execPath), psq(bin.script)];
  if (model) args.push(psq('--model'), psq(model));
  if (role) args.push(psq('--agent'), psq(role));
  if (!IS_WIN) {
    const sh = [
      '#!/bin/sh',
      '# Kilohub — profile ' + agent + ' (generated automatically)',
      ...shEnvLines(agent),
      'cd -- ' + shq(project) + ' || exit 1',
      'echo ' + shq('Kilohub · ' + agent + ' · ' + path.basename(project))
    ];
    const shArgs = [shq(process.execPath), shq(bin.script)];
    if (model) shArgs.push(shq('--model'), shq(model));
    if (role) shArgs.push(shq('--agent'), shq(role));
    sh.push(shArgs.join(' '));
    return { script: sh.join('\n'), project, model, role, ext: '.sh' };
  }
  lines.push(args.join(' '));
  lines.push('');
  return { script: lines.join('\r\n'), project, model, role, ext: '.ps1' };
}

function buildLoginScript(agent) {
  ensureProfile(agent);
  const p = profilePaths(agent);
  const bin = findKiloBin();
  const lines = [
    '# Kilohub — sign in to Kilo for profile ' + agent,
    '$Host.UI.RawUI.WindowTitle = ' + psq('Sign in · Kilo · ' + agent),
    ...profileEnvLines(agent),
    'Set-Location -LiteralPath ' + psq(p.base),
    'Write-Host ' + psq('Kilohub · sign in to Kilo Gateway · ' + agent) + ' -ForegroundColor Cyan',
    'Write-Host ' + psq('1) Choose a provider Kilo Gateway.') + ' -ForegroundColor DarkGray',
    'Write-Host ' + psq('2) Complete sign-in in the browser and return here.') + ' -ForegroundColor DarkGray',
    'Write-Host ' + psq('3) Click Verify in Kilohub to detect the new token.') + ' -ForegroundColor DarkGray',
    '',
    ['&', psq(process.execPath), psq(bin.script), psq('auth'), psq('login')].join(' '),
    '',
    'Write-Host ' + psq('After signing in, close this window and click Verify in Kilohub.') + ' -ForegroundColor Green',
    ''
  ];
  if (!IS_WIN) {
    const sh = [
      '#!/bin/sh',
      '# Kilohub — sign in to Kilo for profile ' + agent,
      ...shEnvLines(agent),
      'cd -- ' + shq(p.base),
      'echo ' + shq('Kilohub · sign in to Kilo Gateway · ' + agent),
      shq(process.execPath) + ' ' + shq(bin.script) + ' ' + shq('auth') + ' ' + shq('login')
    ];
    return { script: sh.join('\n'), authFile: p.auth, project: p.base, ext: '.sh' };
  }
  return { script: lines.join('\r\n'), authFile: p.auth, project: p.base, ext: '.ps1' };
}

function openTab(title, file) {
  if (process.env.NK_NO_TERMINAL === '1') return { ok: true, method: 'script', script: file, spawned: false };
  if (!IS_WIN) {
    // POSIX: try the user's terminal emulator; the script itself is always
    // written so the user can run it manually if no emulator is available.
    const term = process.env.NK_TERMINAL || (process.platform === 'darwin' ? 'osascript' : 'x-terminal-emulator');
    try {
      const args = process.platform === 'darwin'
        ? ['-e', 'tell application "Terminal" to do script "sh ' + file + '"']
        : ['-e', 'sh', file];
      const c = spawn(term, args, { detached: true, stdio: 'ignore' });
      c.unref();
      return { ok: true, method: term, script: file, spawned: true };
    } catch {
      return { ok: false, error: 'Terminal not found (' + term + '). Run the script manually: sh ' + file, script: file };
    }
  }
  const args = ['-w', '0', 'new-tab', '--title', title, 'powershell.exe', '-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', file];
  let method = 'wt';
  try {
    const child = spawn('wt.exe', args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {
      try {
        const c2 = spawn('powershell.exe', ['-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', file], { detached: true, stdio: 'ignore' });
        c2.unref();
      } catch {}
    });
    child.unref();
  } catch {
    method = 'powershell';
    try {
      const c2 = spawn('powershell.exe', ['-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', file], { detached: true, stdio: 'ignore' });
      c2.unref();
    } catch (e) { return { ok: false, error: e.message }; }
  }
  return { ok: true, method, script: file, spawned: true };
}

function open(agent, opts) {
  if (!S.agent(agent)) return { ok: false, error: 'Unknown account' };
  let built;
  try { built = buildScript(agent, opts || {}); }
  catch (e) { return { ok: false, error: e.message }; }
  ensureDir(DIRS.terminal);
  const ext = built.ext || '.ps1';
  const file = path.join(DIRS.terminal, agent + '-' + Date.now() + ext);
  fs.writeFileSync(file, (ext === '.sh' ? '' : '\uFEFF') + built.script, 'utf8');
  const r = openTab('Kilo · ' + agent, file);
  if (!r.ok) return r;
  log.info(`TUI opened: ${agent} → ${built.project}`);
  return { ...r, project: built.project, model: built.model, role: built.role };
}

function openLogin(agent) {
  if (!S.agent(agent)) return { ok: false, error: 'Unknown account' };
  let built;
  try { built = buildLoginScript(agent); }
  catch (e) { return { ok: false, error: e.message }; }
  ensureDir(DIRS.terminal);
  const ext = built.ext || '.ps1';
  const file = path.join(DIRS.terminal, 'login-' + agent + '-' + Date.now() + ext);
  fs.writeFileSync(file, (ext === '.sh' ? '' : '\uFEFF') + built.script, 'utf8');
  const r = openTab('Sign in · Kilo · ' + agent, file);
  if (!r.ok) return r;
  log.info(`Opened sign-in for Kilo: ${agent}`);
  return { ...r, authFile: built.authFile };
}

module.exports = { open, openLogin, buildScript, buildLoginScript };
