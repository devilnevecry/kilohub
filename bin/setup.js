#!/usr/bin/env node
'use strict';
/* Kilohub offline setup: configure accounts' MCP/models/quota directly in their
 * profiles — no web panel, no hub.token, no server API. */
const { AGENT_IDS, hasAuth } = require('../core/paths');
const { parseAccounts } = require('../core/runner');
const mcp = require('../core/mcp');
const models = require('../core/models');
const quota = require('../core/quota');
const config = require('../core/config');
const kiloDb = require('../core/kilo-db');
const S = require('../core/state');

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1];
      if (v !== undefined && !v.startsWith('--')) { flags[k] = v; i++; }
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

function accountsOf(flags) {
  const spec = flags.accounts || 'all';
  return spec === 'all' ? AGENT_IDS.slice() : parseAccounts(spec);
}

function help() {
  console.log(`Kilohub offline setup (без сервера)
  node bin/setup.js status [--accounts all|account1,account3|1,3]
  node bin/setup.js mcp list [--accounts ...]
  node bin/setup.js mcp apply <id> [id...] [--accounts ...]
  node bin/setup.js mcp add <id> --command "npx -y pkg" [--name ...] [--url ...] [--override] [--accounts ...]
  node bin/setup.js mcp remove <id> [--accounts ...]
  node bin/setup.js mcp migrate-shared [--accounts ...]
  node bin/setup.js mcp verify [--accounts ...]
  node bin/setup.js models list
  node bin/setup.js models apply <code|reason|fast|review|free> [--accounts ...]
  node bin/setup.js models set <kilo/provider/model> [--variant V] [--accounts ...]
  node bin/setup.js quota limit <N> [--accounts ...]
  node bin/setup.js quota reset <hour> [--accounts ...]
  node bin/setup.js quota offset <N> [--accounts ...]
  node bin/setup.js sync [--accounts ...]
`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const { flags, rest } = parseFlags(argv.slice(1));
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return help();
  const accounts = accountsOf(flags);

  if (cmd === 'status') {
    for (const a of accounts) {
      const agent = S.agent(a);
      console.log([a,
        'auth=' + (hasAuth(a) ? 'ok' : 'нужен вход'),
        'mcp=' + mcp.selectedFor(a).join(','),
        'model=' + (agent.model || '—'),
        'quota=' + ((agent.quota && agent.quota.limit) || '—')
      ].join('  '));
    }
    return;
  }
  if (cmd === 'sync') {
    const res = accounts.map(a => {
      try {
        const fixed = kiloDb.repairKiloDb(a);
        config.syncAgent(a);
        return a + ': ok' + (fixed && fixed.changed ? ' (пути kilo.db обновлены)' : '');
      } catch (e) { return a + ': ' + e.message; }
    });
    console.log(res.join('\n'));
    return;
  }
  if (cmd === 'mcp') {
    const sub = rest[0] || 'list';
    if (sub === 'list') {
      for (const a of accounts) console.log(a + ': ' + mcp.selectedFor(a).join(','));
      return;
    }
    if (sub === 'apply') {
      const ids = rest.slice(1);
      if (!ids.length) throw new Error('Укажи id MCP: node bin/setup.js mcp apply git fetch --accounts account1,account3');
      const known = new Set(mcp.all(accounts[0]).map(e => e.id));
      const bad = ids.filter(id => !known.has(id));
      if (bad.length) throw new Error('Неизвестные MCP id: ' + bad.join(', ') + ' (доступны: ' + [...known].join(', ') + ')');
      const r = mcp.apply(ids, accounts);
      console.log(JSON.stringify(r, null, 1));
      return;
    }
    if (sub === 'add') {
      const id = rest[1];
      if (!id) throw new Error('Укажи id: node bin/setup.js mcp add myid --command "npx -y pkg"');
      const entry = mcp.addCustom({ id, name: flags.name, command: flags.command, url: flags.url, description: flags.description, override: !!flags.override }, accounts);
      console.log('Добавлен MCP ' + entry.id + ' у ' + entry.accounts.join(', '));
      return;
    }
    if (sub === 'remove') {
      const id = rest[1];
      if (!id) throw new Error('Укажи id MCP для удаления');
      mcp.removeCustom(id, accounts);
      console.log('Удалён MCP ' + id + ' у ' + accounts.join(', '));
      return;
    }
    if (sub === 'migrate-shared') {
      const r = mcp.migrateShared(accounts);
      console.log(JSON.stringify(r, null, 1));
      return;
    }
    if (sub === 'verify') {
      for (const a of accounts) {
        const s = mcp.status(a);
        console.log(a + ': ' + Object.entries(s.tools).filter(([, v]) => v).map(([k]) => k).join(',') +
          ' · missing: ' + s.servers.filter(x => x.selected && x.missing.length).map(x => x.id + '(' + x.missing.join('/') + ')').join(',') || 'нет');
      }
      return;
    }
    throw new Error('Неизвестная команда mcp: ' + sub);
  }
  if (cmd === 'models') {
    const sub = rest[0] || 'list';
    const cat = await models.get();
    if (sub === 'list') {
      for (const m of cat.models) console.log(m.cli + (m.free ? ' [free]' : ''));
      return;
    }
    if (sub === 'apply') {
      const role = rest[1];
      if (!role) throw new Error('Укажи роль: code|reason|fast|review|free');
      const r = models.applyPreset(accounts, role);
      console.log(r.role + ' → ' + r.model + ' · ' + r.accounts.join(','));
      return;
    }
    if (sub === 'set') {
      const ref = rest[1];
      if (!ref) throw new Error('Укажи модель: kilo/provider/model');
      const r = models.setModel(accounts, ref, flags.variant);
      console.log(ref + ' → ' + r.join(','));
      return;
    }
    throw new Error('Неизвестная команда models: ' + sub);
  }
  if (cmd === 'quota') {
    const sub = rest[0];
    const val = rest[1];
    if (!sub || val === undefined) throw new Error('Использование: quota limit|reset|offset <значение>');
    for (const a of accounts) {
      if (sub === 'limit') quota.setLimit(a, Number(val));
      else if (sub === 'reset') quota.setResetHour(a, Number(val));
      else if (sub === 'offset') quota.setOffset(a, Number(val));
      else throw new Error('Неизвестная команда quota: ' + sub);
      console.log(a + ': ' + sub + '=' + val);
    }
    return;
  }
  throw new Error('Неизвестная команда: ' + cmd);
}

main().catch(e => { console.error('Ошибка: ' + e.message); process.exit(1); });
