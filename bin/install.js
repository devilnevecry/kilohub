#!/usr/bin/env node
'use strict';
/*
 * Kilohub installer — the first thing a new user runs after cloning the repo.
 *
 *   node bin/install.js            interactive
 *   node bin/install.js -n 3 -y    non-interactive, 3 accounts
 *
 * It checks Node and the Kilo CLI, asks how many accounts are needed, creates
 * isolated profiles/projects for every account, writes configs and installs
 * `kilo`, `kilo1..kiloN` into PATH. Re-running is safe and adds missing
 * accounts without touching existing profiles or sessions.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOME = process.env.NK_HOME ? path.resolve(process.env.NK_HOME) : ROOT;
const DATA = path.join(HOME, 'data');
const ACCOUNTS_FILE = path.join(DATA, 'accounts.json');
const MIN_ACCOUNTS = 1;
const MAX_ACCOUNTS = 9;
const DEFAULT_ACCOUNTS = 5;
const WIN = process.platform === 'win32';

const C = process.env.NO_COLOR ? { g: '', y: '', r: '', b: '', d: '', x: '' } : {
  g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', b: '\x1b[36m', d: '\x1b[90m', x: '\x1b[0m'
};
const ok = (m) => console.log('  ' + C.g + '✓' + C.x + ' ' + m);
const warn = (m) => console.log('  ' + C.y + '!' + C.x + ' ' + m);
const bad = (m) => console.log('  ' + C.r + '✗' + C.x + ' ' + m);

function parseArgs(argv) {
  const flags = { yes: false, skipKilo: false, noCli: false, dryRun: false, help: false, accounts: null, installKilo: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') flags.help = true;
    else if (a === '-y' || a === '--yes') flags.yes = true;
    else if (a === '--skip-kilo') flags.skipKilo = true;
    else if (a === '--install-kilo') flags.installKilo = true;
    else if (a === '--no-cli') flags.noCli = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '-n' || a === '--accounts') { flags.accounts = argv[++i]; }
    else if (a.startsWith('--accounts=')) flags.accounts = a.slice('--accounts='.length);
    else if (/^\d+$/.test(a) && flags.accounts == null) flags.accounts = a;
    else throw new Error('Unknown option: ' + a);
  }
  return flags;
}

function help() {
  console.log([
    'Kilohub installer',
    '',
    '  node bin/install.js                 interactive setup',
    '  node bin/install.js -n 3            create 3 account',
    '  node bin/install.js -n 3 -y         without prompts (Kilo automatically installed if missing)',
    '',
    'Run options:',
    '  -n, --accounts N   number of accounts (1..' + MAX_ACCOUNTS + ')',
    '  -y, --yes          noninteractive',
    '  --skip-kilo        skip check for Kilo CLI',
    '  --install-kilo     install Kilo CLI via npm, if missing',
    '  --no-cli           skip command installation kilo/kiloN in PATH',
    '  --dry-run          preview without changes',
    '  -h, --help         show shortcuts'
  ].join('\n'));
}

function ask(question, fallback) {
  if (!process.stdin.isTTY) return Promise.resolve(fallback);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim() || fallback);
    });
  });
}

function readSavedCount() {
  try {
    const n = Number(JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')).count);
    if (Number.isInteger(n) && n >= MIN_ACCOUNTS) return Math.min(MAX_ACCOUNTS, n);
  } catch { /* not installed */ }
  return null;
}

function readProfileCount() {
  let max = 0;
  try {
    for (const name of fs.readdirSync(path.join(HOME, 'profiles'))) {
      const m = /^account(\d+)$/.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch { /* fresh clone */ }
  return max ? Math.min(MAX_ACCOUNTS, max) : null;
}

function validCount(raw) {
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= MIN_ACCOUNTS && n <= MAX_ACCOUNTS ? n : null;
}

function nodeVersionOk() {
  const major = Number(process.versions.node.split('.')[0]);
  return major >= 22;
}

function findKilo() {
  try {
    const { findKiloBin } = require('../core/paths');
    return { bin: findKiloBin(), error: null };
  } catch (e) {
    return { bin: null, error: e.message };
  }
}

function installKiloCli() {
  const npm=require('../core/proc').npmInvocation('npm',['install','-g','@kilocode/cli']);
  console.log('  ' + C.d + 'npm install -g @kilocode/cli' + C.x);
  const r = spawnSync(npm.file,npm.args,{stdio:'inherit',windowsHide:true});
  return r.status === 0;
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) return help();
  if (!flags.dryRun && fs.existsSync(path.join(DATA, 'server.lock'))) {
    throw new Error('Stop Kilohub first with nk stop and wait until it exits.');
  }

  console.log('\n' + C.b + 'Kilohub — installation' + C.x);
  console.log('  folder: ' + HOME + '\n');

  // 1. Node.js
  if (!nodeVersionOk()) {
    bad('Requires Node.js 22 or newer (current ' + process.versions.node + ').');
    console.log('  Download LTS: https://nodejs.org/');
    process.exitCode = 1;
    return;
  }
  ok('Node.js ' + process.versions.node);

  // 2. Kilo CLI
  let kilo = { bin: null, error: null };
  if (flags.skipKilo) {
    warn('check Kilo CLI skipped (--skip-kilo)');
  } else {
    kilo = findKilo();
    if (kilo.bin) {
      ok('Kilo CLI ' + (kilo.bin.version || '') + ' — ' + kilo.bin.script);
    } else {
      warn('Kilo CLI not found.');
      console.log('  ' + C.d + 'Required to run tasks.' + C.x);
      let install = flags.installKilo;
      if (!install && !flags.yes) {
        const a = await ask('  Install Kilo CLI now via npm? [Y/n]: ', 'y');
        install = !/^n/i.test(a);
      } else if (!install && flags.yes) {
        install = true;
      }
      if (install && !flags.dryRun) {
        if (installKiloCli()) kilo = findKilo();
        if (!kilo.bin) {
          bad('Kilo CLI still missing. Install manually: npm i -g @kilocode/cli');
          if (kilo.error) console.log('  ' + C.d + kilo.error + C.x);
        } else {
          ok('Kilo CLI ' + (kilo.bin.version || '') + ' — ' + kilo.bin.script);
        }
      } else {
        warn('Continuing without Kilo CLI — install later: npm i -g @kilocode/cli');
        if (kilo.error) console.log('  ' + C.d + kilo.error + C.x);
      }
    }
  }

  // 3. How many accounts
  const saved = readSavedCount() || readProfileCount() || DEFAULT_ACCOUNTS;
  let count = null;
  if (flags.accounts != null) {
    count = validCount(flags.accounts);
    if (!count) throw new Error('--accounts must be a number ' + MIN_ACCOUNTS + '..' + MAX_ACCOUNTS);
  } else if (flags.yes || !process.stdin.isTTY) {
    count = saved;
  } else {
    for (;;) {
      const answer = await ask('\nHow many accounts? [' + MIN_ACCOUNTS + '..' + MAX_ACCOUNTS + '] (' + saved + '): ', String(saved));
      count = validCount(answer);
      if (count) break;
      warn('Enter a number from ' + MIN_ACCOUNTS + ' to ' + MAX_ACCOUNTS + '.');
    }
  }
  ok('accounts: ' + count + ' (account1..account' + count + ')');

  if (flags.dryRun) {
    console.log('\n' + C.b + 'Plan (--dry-run):' + C.x);
    for (let i = 1; i <= count; i++) console.log('  profiles/account' + i + ', projects/account' + i);
    console.log('  data/accounts.json: count=' + count);
    console.log('  Kilo configuration, AGENTS.md and Git identity');
    if (!flags.noCli) console.log('  commands: nk, kilo, ' + Array.from({ length: count }, (_, i) => 'kilo' + (i + 1)).join(', '));
    if (flags.skipKilo || kilo.bin) console.log('\nReady to install.');
    return;
  }

  // Persist the count first: paths.js reads data/accounts.json at load time.
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify({
    version: 1,
    count,
    updatedAt: new Date().toISOString()
  }, null, 2) + '\n', 'utf8');

  // Reload paths with the new count (it caches AGENT_IDS on require).
  process.env.NK_ACCOUNTS = String(count);
  delete require.cache[require.resolve('../core/paths')];
  const paths = require('../core/paths');
  const S = require('../core/state');
  const config = require('../core/config');
  const kiloDb = require('../core/kilo-db');

  console.log('\n' + C.b + 'Creating profiles' + C.x);
  paths.ensureDirs();
  for (const id of paths.AGENT_IDS) {
    paths.ensureProfile(id);
    fs.mkdirSync(path.join(paths.DIRS.projects, id), { recursive: true });
    ok(id);
  }

  // Create/merge state so the panel starts with exactly these agents.
  S.load();
  S.saveNow();

  console.log('\n' + C.b + 'Configuring paths and profiles' + C.x);
  const repaired = kiloDb.repairProfiles(paths.AGENT_IDS, { busyTimeout: 500 });
  for (const id of paths.AGENT_IDS) {
    if (repaired[id] && repaired[id].changed) ok(id + ': kilo.db paths updated');
    if (repaired[id] && repaired[id].error) warn(id + ': ' + repaired[id].error);
  }
  const synced = config.syncAll();
  const failed = synced.filter(x => x && x.error);
  if (failed.length) {
    for (const f of failed) warn(f.agent + ': ' + f.error);
  } else {
    ok('kilo.json and AGENTS.md for ' + paths.AGENT_IDS.length + ' profiles');
  }

  if (!flags.noCli) {
    console.log('\n' + C.b + 'Installing commands' + C.x);
    try {
      const r = require('./install-cli').installCli();
      if (r.pathState.startsWith('manual')) warn('PATH not changed automatically: ' + r.target);
    } catch (e) {
      warn('shortcuts not installed: ' + e.message);
    }
  }

  console.log('\n' + C.g + 'Done.' + C.x);
  console.log('  Dashboard:      node bin/launch.js  (or npm run launch)');
  if (!flags.noCli) console.log('  Profiles:    nk profile list · nk profile add · nk profile login 1');
  console.log('              ' + (WIN ? 'Launch: platform\\windows\\start.bat' : './platform/' + (process.platform === 'darwin' ? 'macos' : 'linux') + '/start.sh'));
  if (!flags.noCli) console.log('  Kilo:       kilo      — choose an account');
  if (!flags.noCli) console.log('              kilo1..' + 'kilo' + count + ' — specific account');
  console.log('  Sign in: open the dashboard and click Sign in on an account');
  console.log('              (or run node bin/nk.js profile login 1)');
  console.log('  You can run setup again without losing data or sessions.\n');
}

main().catch(e => {
  console.error('\n' + C.r + 'Setup interrupted:' + C.x + ' ' + e.message);
  process.exitCode = 1;
});
