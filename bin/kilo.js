#!/usr/bin/env node
'use strict';
/* Run the real Kilo CLI in the current folder with one account's isolated
 * profile. Usage: kilo.js [1..5|accountN|account1..5] [kilo args...] */
const readline = require('readline');
const { spawn } = require('child_process');
const { AGENT_IDS, agentEnv, findKiloBin, hasAuth } = require('../core/paths');
const { repairKiloDb } = require('../core/kilo-db');

function accountFromArg(arg) {
  if (!arg) return null;
  const s = String(arg).toLowerCase();
  const named = s.match(/^account(\d+)$/);
  const numbered = /^\d+$/.test(s);
  const id = named ? 'account' + named[1] : numbered ? 'account' + s : null;
  const max = AGENT_IDS.length;
  if (!id || !AGENT_IDS.includes(id)) throw new Error('Invalid account: ' + arg + ' (expected 1..' + max + ' or account1..account' + max + ')');
  return id;
}

async function chooseAccount() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const max = AGENT_IDS.length;
  console.log('Which account?');
  for (const a of AGENT_IDS) console.log('  ' + a.slice(-1) + ' — ' + a);
  const answer = await new Promise(resolve => rl.question('Number [1-' + max + ']: ', resolve));
  rl.close();
  return accountFromArg(answer.trim());
}

async function main() {
  const args = process.argv.slice(2);
  let account = null;
  let rest = args;
  if (args[0] === '--account') {
    account = accountFromArg(args[1]);
    rest = args.slice(2);
  } else if (args.length && /^(?:\d+|account\d+)$/i.test(args[0])) {
    account = accountFromArg(args[0]);
    rest = args.slice(1);
  }
  if (!account) account = await chooseAccount();
  if (!(rest[0] === 'auth' && rest[1] === 'login') && !hasAuth(account)) {
    throw new Error(account + ' not authenticated — sign in via the dashboard or `nk profile login ' + account + '`, then try again');
  }
  // Profiles copied from another OS (or renamed folders) keep stale paths in
  // kilo.db; Kilo then dies with "Unexpected server error" on bootstrap.
  try {
    const repaired = repairKiloDb(account);
    if (repaired && repaired.changed) console.error('Kilohub: profile paths ' + account + ' updated for this OS');
  } catch { /* best effort: let Kilo report its own error */ }
  const bin = findKiloBin();
  const child = spawn(bin.node, [bin.script, ...rest], {
    cwd: process.cwd(), env: agentEnv(account), stdio: 'inherit', windowsHide: false
  });
  child.on('error', e => { console.error('Could not start Kilo: ' + e.message); process.exit(1); });
  child.on('exit', (code, sig) => process.exit(sig ? 1 : (code || 0)));
}

main().catch(e => { console.error('Error: ' + e.message); process.exit(1); });
