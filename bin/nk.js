#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const runner = require('../core/runner');
const { hasAuth, DIRS, AGENT_IDS } = require('../core/paths');
const { parseAccounts } = require('../core/runner');

const ROOT = path.resolve(__dirname, '..');
// Honor NK_HOME (documented portable runtime location) instead of ROOT/data.
const DATA = DIRS.data;
const TOKEN_FILE = path.join(DATA, 'hub.token');
const SERVER_FILE = path.join(DATA, 'server.json');

const C = process.env.NO_COLOR ? { r: '', g: '', y: '', b: '', d: '', x: '' } : {
  r: '\x1b[31m', g: '\x1b[32m', y: '\x1b[33m', b: '\x1b[36m', d: '\x1b[90m', x: '\x1b[0m'
};

function readJson(p, f) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return f; } }
function token() { try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { return ''; } }
function base() {
  const s = readJson(SERVER_FILE, null);
  return 'http://127.0.0.1:' + ((s && s.port) || process.env.NK_PORT || 4577);
}

async function api(pathname, opts) {
  const t = token();
  if (!t) throw new Error('Токен не найден. Запусти пульт: nk start');
  let res;
  try {
    res = await fetch(base() + pathname, {
      method: (opts && opts.method) || 'GET',
      headers: { 'X-NK-Token': t, 'Content-Type': 'application/json' },
      body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout((opts && opts.timeout) || 60000)
    });
  } catch {
    throw new Error('Пульт не отвечает на ' + base() + '. Запусти start.bat (или nk start).');
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
  return data;
}

function fmtTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function fmtDur(ms) {
  if (!ms) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + ' с';
  const m = Math.round(s / 60);
  if (m < 60) return m + ' мин';
  return Math.round(m / 60) + ' ч';
}
function pad(s, n) { s = String(s == null ? '' : s); return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length); }
function statusColor(s) {
  if (s === 'working') return C.b + 'работает' + C.x;
  if (s === 'queued') return C.y + 'очередь' + C.x;
  if (s === 'limit') return C.r + 'лимит' + C.x;
  if (s === 'error') return C.r + 'ошибка' + C.x;
  return C.g + 'свободен' + C.x;
}

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (k === 'no-worktree') { flags.worktree = false; continue; }
      if (k === 'worktree') { flags.worktree = true; continue; }
      if (k === 'free' || k === 'train' || k === 'refresh' || k === 'all' || k === 'wait' || k === 'json' || k === 'yes' || k === 'purge') { flags[k] = true; continue; }
      const v = argv[i + 1];
      if (v !== undefined && !v.startsWith('--')) { flags[k] = v; i++; }
      else flags[k] = true;
    } else rest.push(a);
  }
  return { flags, rest };
}

function accountsOf(flags, fallbackAll) {
  if (!flags.agents) return fallbackAll ? AGENT_IDS.slice() : [];
  return String(flags.agents).split(',').map(s => s.trim()).filter(Boolean);
}

async function cmdRun(flags, _rest) {
  const agents = parseAccounts(flags.accounts);
  const missing = [];
  for (const a of agents) { try { if (!hasAuth(a)) missing.push(a); } catch { missing.push(a); } }
  if (missing.length) {
    throw new Error('Не авторизованы: ' + missing.join(', ') + '. Войди в аккаунт через: nk open <аккаунт> (или в настройках панели), затем повтори запуск.');
  }
  const started = [];
  for (const a of agents) {
    const r = await runner.start(a);
    if (!r.ok) throw new Error('Не удалось запустить ' + a + ': ' + (r.error || 'unknown'));
    started.push(r);
  }
  for (const r of started) console.log(C.g + 'Запущен ' + r.agent + ' (Kilo CLI): pid ' + r.pid + ' · порт ' + r.port + C.x);
  return started;
}

async function cmdStatus(_flags) {
  const s = await api('/api/state');
  console.log(`${C.b}Kilohub${C.x} v${s.server.version} · ${s.server.url} · pid ${s.server.pid} · ${s.server.kilo.found ? 'Kilo ' + s.server.kilo.version : C.r + 'Kilo не найден' + C.x}`);
  if (s.server.kilo.error) console.log(C.r + '  ' + s.server.kilo.error + C.x);
  console.log('');
  console.log(C.d + pad('аккаунт', 10) + pad('статус', 12) + pad('квота', 14) + pad('модель', 40) + 'сброс' + C.x);
  for (const a of s.agents) {
    const q = a.quota;
    const st = q.limited ? 'limit' : a.status;
    console.log(
      pad(a.id, 10) + pad('', 2) + statusColor(st) + ' '.repeat(Math.max(0, 12 - 8)) +
      pad(q.used + '/' + q.limit + ' (' + Math.round(q.pct) + '%)', 14) +
      pad((a.model || '—').replace('kilo/', ''), 40) + fmtTime(q.resetAt)
    );
  }
  const active = s.tasks.filter(t => ['queued', 'running'].includes(t.status));
  console.log('\n' + C.d + 'Очередь: ' + active.length + ' · Моделей: ' + s.models.count + ' (free ' + s.models.freeCount + ') · MCP: ' + s.mcp.servers.filter(x => x.selected).length + C.x);
  if (s.models.error) console.log(C.y + 'Модели: ' + s.models.error + C.x);
  const started = runner.started();
  if (started.length) {
    const rows = runner.status(started);
    console.log('\n' + C.b + 'CLI-режим (nk run):' + C.x);
    for (const r of rows) {
      const col = r.state === 'running' ? C.g : (r.state === 'exited' ? C.r : C.d);
      console.log('  ' + pad(r.agent, 10) + col + pad(r.state, 8) + 'pid=' + (r.pid || '—') + ' port=' + (r.port || '—'));
    }
  }
}

async function cmdTask(flags, rest) {
  const prompt = rest.join(' ').trim();
  if (!prompt) throw new Error('Использование: nk task "текст задачи" [--agents account1,account2] [--role code] [--project путь] [--no-worktree] [--orchestrator account1]');
  if (flags.orchestrator) {
    const body = { prompt, mode: 'orchestrator', orchestrator: flags.orchestrator === true ? undefined : flags.orchestrator, model: flags.model, variant: flags.variant, project: flags.project, worktree: flags.worktree };
    const r = await api('/api/tasks', { method: 'POST', body });
    console.log(C.g + 'Оркестратор получил задачу ' + r.tasks[0].id + C.x);
    return;
  }
  const body = {
    prompt, accounts: accountsOf(flags, true), role: flags.role || 'code', model: flags.model,
    variant: flags.variant, project: flags.project, worktree: flags.worktree
  };
  const r = await api('/api/tasks', { method: 'POST', body });
  console.log(C.g + 'Создано задач: ' + r.tasks.length + C.x);
  for (const t of r.tasks) console.log('  ' + t.id + '  ' + t.account + '  ' + (t.worktree ? 'worktree' : 'проект'));
}

async function cmdQueue() {
  const s = await api('/api/state');
  const list = s.tasks.filter(t => ['queued', 'running'].includes(t.status));
  if (!list.length) return console.log(C.d + 'Очередь пуста.' + C.x);
  for (const t of list) {
    console.log(`${t.id}  ${pad(t.account, 9)} ${pad(t.status, 9)} ${pad(t.role || '', 10)} ${t.title}`);
  }
}

async function cmdTasks(flags) {
  const s = await api('/api/state');
  const n = Number(flags.limit) || 25;
  for (const t of s.tasks.slice(0, n)) {
    const col = t.status === 'done' ? C.g : t.status === 'error' ? C.r : t.status === 'cancelled' ? C.d : C.y;
    console.log(`${t.id}  ${pad(t.account, 9)} ${col}${pad(t.status, 10)}${C.x} ${pad(fmtDur(t.durationMs), 7)} ${t.title}`);
  }
}

async function cmdTaskAction(action, id) {
  if (!id) throw new Error('Укажи id задачи');
  const r = await api('/api/tasks/' + encodeURIComponent(id) + '/' + action, { method: 'POST' });
  console.log(JSON.stringify(r, null, 2));
}

async function cmdLogs(id) {
  if (!id) throw new Error('Укажи id задачи');
  const r = await api('/api/tasks/' + encodeURIComponent(id) + '/log');
  console.log(r.log || '(лог пуст)');
}

async function cmdOpen(id) {
  if (!id) throw new Error('Укажи аккаунт: nk open account1');
  const r = await api('/api/agents/' + encodeURIComponent(id) + '/tui', { method: 'POST', body: {} });
  console.log(C.g + 'TUI открыт: ' + r.method + C.x + ' · ' + r.project);
}

async function cmdModels(flags) {
  const cat = await api('/api/models' + (flags.refresh ? '?refresh=1' : ''), { timeout: 120000 });
  if (flags.json) return console.log(JSON.stringify(cat, null, 2));
  if (flags.apply) {
    const r = await api('/api/models/apply', { method: 'POST', body: { role: flags.apply, accounts: accountsOf(flags, true) } });
    console.log(C.g + 'Пресет ' + r.role + ' → ' + r.model + (r.variant ? ' · ' + r.variant : '') + C.x);
    console.log('Аккаунты: ' + r.accounts.join(', '));
    return;
  }
  if (flags.set) {
    const r = await api('/api/models/set', { method: 'POST', body: { model: flags.set, variant: flags.variant, accounts: accountsOf(flags, true) } });
    console.log(C.g + 'Модель применена: ' + r.accounts.join(', ') + C.x);
    return;
  }
  console.log(C.b + 'Моделей: ' + cat.count + ' · free: ' + cat.freeCount + C.x + ' · обновлено ' + fmtTime(cat.at) + (cat.error ? ' · ' + C.r + cat.error + C.x : ''));
  console.log('\n' + C.d + 'Пресеты ролей:' + C.x);
  for (const p of cat.presets) console.log('  ' + pad(p.role, 10) + pad(p.model || '—', 52) + (p.variant || '') + (p.free ? ' · free' : '') + (p.train ? ' · may train' : ''));
  console.log('\n' + C.d + 'Модели:' + C.x);
  for (const m of cat.models) {
    if (flags.free && !m.free) continue;
    if (flags.train && !m.train) continue;
    console.log('  ' + pad(m.cli, 60) + (m.free ? C.g + 'free' + C.x : 'paid') + (m.train ? ' · train' : '') + (m.variants.length ? ' · ' + m.variants.join('/') : ''));
  }
}

async function cmdMcp(flags, rest) {
  const sub = rest[0] || 'list';
  if (sub === 'list') {
    const r = await api('/api/mcp?agent=' + (flags.agent || AGENT_IDS[0]));
    console.log(C.d + 'Зависимости: ' + Object.entries(r.tools).filter(([, v]) => v).map(([k]) => k).join(', ') + C.x);
    for (const s of r.servers) {
      const sel = s.selected ? C.g + '✓' + C.x : ' ';
      const miss = s.missing.length ? C.r + ' (нет: ' + s.missing.join(', ') + ')' + C.x : '';
      console.log(` ${sel} ${pad(s.id, 12)} ${pad(s.type, 7)} ${s.name}${miss}`);
    }
    return;
  }
  if (sub === 'apply') {
    const ids = rest.slice(1);
    if (!ids.length) throw new Error('Укажи id серверов: nk mcp apply git fetch --agents account1,account2');
    const r = await api('/api/mcp/apply', { method: 'POST', body: { ids, accounts: accountsOf(flags, true) } });
    console.log(C.g + 'MCP применены: ' + ids.join(', ') + C.x);
    console.log(JSON.stringify(r.result, null, 2));
    return;
  }
  if (sub === 'verify') {
    const id = rest[1];
    const r = await api('/api/mcp/verify', { method: 'POST', body: id ? { id, agent: flags.agent || AGENT_IDS[0] } : { all: true, agent: flags.agent || AGENT_IDS[0] }, timeout: 180000 });
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (sub === 'install') {
    const id = rest[1];
    if (!id) throw new Error('Укажи id: nk mcp install uv|playwright');
    const r = await api('/api/mcp/install', { method: 'POST', body: { id }, timeout: 900000 });
    console.log((r.ok ? C.g + 'Готово' : C.r + 'Ошибка') + C.x + '\n' + r.log);
    return;
  }
  if (sub === 'add') {
    const body = { id: rest[1], name: flags.name, command: flags.command, url: flags.url, description: flags.description };
    if (!body.id) throw new Error('Использование: nk mcp add <id> --command "npx -y пакет" [--url URL]');
    const r = await api('/api/mcp/custom', { method: 'POST', body });
    console.log(C.g + 'Добавлен ' + r.entry.id + C.x);
    return;
  }
  if (sub === 'remove') {
    await api('/api/mcp/custom/' + encodeURIComponent(rest[1]), { method: 'DELETE' });
    console.log(C.g + 'Удалён ' + rest[1] + C.x);
    return;
  }
  throw new Error('Неизвестная команда mcp: ' + sub);
}

async function cmdQuota(flags, rest) {
  const agent = rest[0] || AGENT_IDS[0];
  let body = null;
  if (flags.limit !== undefined) body = { action: 'set-limit', value: Number(flags.limit) };
  else if (flags.reset !== undefined) body = { action: 'set-reset', value: Number(flags.reset) };
  else if (flags.offset !== undefined) body = { action: 'set-offset', value: Number(flags.offset) };
  else if (flags.adjust !== undefined) body = { action: 'adjust', value: Number(flags.adjust) };
  else if (flags.calibrate !== undefined) body = { action: 'calibrate', value: Number(flags.calibrate) };
  else if (flags['reset-counter']) body = { action: 'reset' };
  else if (flags.clear) body = { action: 'clear' };
  if (body) {
    const r = await api('/api/quota/' + encodeURIComponent(agent), { method: 'POST', body });
    console.log(C.g + agent + ': ' + r.quota.used + '/' + r.quota.limit + ' (' + Math.round(r.quota.pct) + '%), остаток ' + r.quota.remaining + C.x);
    return;
  }
  const s = await api('/api/state');
  const a = s.agents.find(x => x.id === agent);
  if (!a) throw new Error('Нет аккаунта ' + agent);
  const q = a.quota;
  console.log(`${C.b}${agent}${C.x}: ${q.used}/${q.limit} (${Math.round(q.pct)}%), остаток ${q.remaining}`);
  console.log(`  измерено: ${q.measured} (БД ${q.dbCount} + live ${q.liveCount}), offset ${q.offset}`);
  console.log(`  окно с ${fmtTime(q.windowStart)}, сброс ${fmtTime(q.resetAt)}, час сброса ${q.resetHour}:00`);
  console.log(`  limit: ${q.limited ? C.r + 'да' + C.x + ' до ' + fmtTime(q.limitedUntil) : 'нет'}${q.calibration ? ' · калибровка ' + fmtTime(q.calibration.at) : ''}`);
  if (q.dbError) console.log(C.y + '  БД: ' + q.dbError + C.x);
}

async function cmdSync() {
  const r = await api('/api/sync', { method: 'POST', timeout: 120000 });
  console.log(C.g + 'Синхронизировано: ' + r.configs.map(c => c.agent).join(', ') + C.x);
  for (const [a, t] of Object.entries(r.git)) console.log('  git ' + a + ': ' + (t.ok ? 'ok (' + t.name + ' <' + t.email + '>)' : 'ошибка: ' + t.error));
}

async function cmdGit(flags, rest) {
  const id = rest[0];
  const action = rest[1] || 'diff';
  if (!id) throw new Error('Использование: nk git <task-id> [diff|merge|rebase|discard]');
  if (action === 'diff') {
    const r = await api('/api/tasks/' + encodeURIComponent(id) + '/diff');
    console.log('Ветка: ' + (r.branch || '—') + ' · ' + r.dir);
    console.log('Файлы: ' + r.files.length + ' · +' + r.added + ' −' + r.deleted + (r.dirty ? ' · есть незакоммиченные' : ''));
    if (r.stat) console.log(r.stat);
    if (r.overlaps && r.overlaps.length) console.log(C.y + 'Пересечение файлов: ' + r.overlaps.map(o => o.task + ' [' + o.files.join(', ') + ']').join('; ') + C.x);
    return;
  }
  const r = await api('/api/tasks/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: {}, timeout: 180000 });
  console.log(JSON.stringify(r, null, 2));
}

async function cmdStore(flags) {
  const store = require('../core/mcp-store');
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise(res => rl.question(q, a => res(String(a || '').trim())));
  try {
    const type = (flags.type || 'mcp').toLowerCase();
    if (type === 'plugins') {
      const extras = store.extras();
      console.log(C.b + 'Дополнения (Kilo plugins):' + C.x);
      extras.forEach((e, i) => console.log('  ' + (i + 1) + ') ' + e.name + ' — ' + e.description + ' [' + e.module + ']'));
      if (!extras.length) { console.log(C.d + 'Список пуст.' + C.x); return; }
      const sel = await ask('Номера через запятую (или "all", Enter — отмена): ');
      if (!sel) return;
      const idxs = sel.toLowerCase() === 'all' ? extras.map((_, i) => i) : sel.split(',').map(s => parseInt(s.trim(), 10) - 1).filter(n => n >= 0 && n < extras.length);
      const accounts = flags.accounts ? parseAccounts(flags.accounts) : null;
      const acctList = accounts && accounts.length ? accounts : (await (async () => {
        const a = await ask('На какие аккаунты? (all / 1,2,3): ');
        return parseAccounts(a || 'all');
      })());
      for (const i of idxs) {
        const e = extras[i];
        console.log(C.b + 'Установка ' + e.name + '…' + C.x);
        let kiloBin = null;
        try { kiloBin = require('../core/paths').findKiloBin(); } catch { kiloBin = null; }
        const { spawnSync } = require('child_process');
        const r = kiloBin
          ? spawnSync(kiloBin.node, [kiloBin.script, 'plugin', e.module, '-g'], { stdio: 'inherit', env: process.env })
          : spawnSync('kilo', ['plugin', e.module, '-g'], { stdio: 'inherit', env: process.env });
        console.log(r.status === 0 ? (C.g + 'Готово: ' + e.name + C.x) : (C.r + 'Ошибка установки ' + e.name + C.x));
      }
      console.log(C.d + 'Аккаунты: ' + acctList.join(', ') + C.x);
      return;
    }

    const accounts = flags.accounts ? parseAccounts(flags.accounts) : null;
    const acctList = accounts && accounts.length ? accounts : null;

    console.log(C.b + 'Загрузка каталога MCP…' + C.x);
    const cat = await store.fetchCatalog({ search: flags.search || '', sort: flags.sort || 'name', refresh: !!flags.refresh, limit: parseInt(flags.limit || '60', 10) });
    console.log('Найдено: ' + cat.items.length + (cat.cached ? ' (из кэша)' : '') + ' · сортировка: ' + (flags.sort || 'name'));

    let items = cat.items;
    if (flags.search) items = store.filterItems(items, flags.search);

    if (flags.ids) {
      const wanted = String(flags.ids).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const chosen = items.filter(s => wanted.includes(s.id.toLowerCase()) || wanted.includes(s.name.toLowerCase()));
      if (!chosen.length) { console.log(C.r + 'Ничего не найдено по ids.' + C.x); return; }
      const accts = acctList || parseAccounts(await ask('На какие аккаунты? (all / 1,2,3): ') || 'all');
      for (const s of chosen) {
        const r = await store.install(s, accts);
        console.log((r.ok ? C.g : C.r) + (r.ok ? 'Установлено' : 'Ошибка') + ': ' + s.name + ' → ' + (r.accounts || []).join(', ') + C.x);
      }
      return;
    }

    if (flags.yes) {
      console.log(C.d + 'Режим --yes без --ids: показываю список. Используй --ids для неинтерактивной установки.' + C.x);
    }

    // interactive list
    const pageSize = 20;
    let page = 0;
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    while (true) {
      const start = page * pageSize;
      const slice = items.slice(start, start + pageSize);
      console.log('');
      console.log(C.b + 'Магазин MCP — страница ' + (page + 1) + '/' + totalPages + C.x);
      slice.forEach((s, i) => {
        const n = start + i + 1;
        console.log('  ' + String(n).padStart(3) + ') ' + C.b + s.name + C.x + '  [' + s.kind + ']' + (s.version ? ' v' + s.version : ''));
        console.log('       ' + (s.description || '').slice(0, 90));
      });
      console.log('');
      const ans = await ask('Номера через запятую, "n"/"p" страницы, "s" поиск, "q" выход: ');
      if (!ans || ans.toLowerCase() === 'q') break;
      if (ans.toLowerCase() === 'n') { if (page < totalPages - 1) page++; continue; }
      if (ans.toLowerCase() === 'p') { if (page > 0) page--; continue; }
      if (ans.toLowerCase() === 's') {
        const q = await ask('Поиск: ');
        items = store.filterItems(cat.items, q);
        page = 0;
        console.log('Найдено: ' + items.length);
        continue;
      }
      const nums = ans.split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n) && n >= 1 && n <= items.length);
      if (!nums.length) { console.log(C.y + 'Ничего не выбрано.' + C.x); continue; }
      const chosen = nums.map(n => items[n - 1]);
      const acctsInput = await ask('На какие аккаунты? (all / 1,2,3): ');
      const accts = parseAccounts(acctsInput || 'all');
      for (const s of chosen) {
        const r = await store.install(s, accts);
        console.log((r.ok ? C.g : C.r) + (r.ok ? 'Установлено' : 'Ошибка') + ': ' + s.name + ' → ' + (r.accounts || []).join(', ') + C.x);
      }
    }
  } finally {
    rl.close();
  }
}

async function cmdDoctor(flags) {
  const d = require('../core/doctor').diagnose();
  if (flags.json) { console.log(JSON.stringify(d, null, 2)); return d; }
  for (const c of d.checks) {
    const mark = c.level === 'ok' ? C.g + '✓' + C.x : c.level === 'warn' ? C.y + '!' + C.x : C.r + '✗' + C.x;
    console.log(mark + ' ' + pad(c.name, 28) + C.d + c.detail + C.x);
  }
  console.log('\n' + (d.ok ? C.g + 'OK' + C.x : C.r + 'Есть критичные проблемы' + C.x) + ` · предупреждений: ${d.warn} · аккаунтов: ${d.accounts}`);
  console.log(C.d + 'Починить: nk repair' + C.x);
  return d;
}

async function cmdRepair() {
  const r = require('../core/doctor').repair();
  for (const a of r.actions) console.log('• ' + a);
  console.log('\n' + (r.diagnose.ok ? C.g + 'Готово, критичных проблем нет' + C.x : C.r + 'Остались проблемы — nk doctor' + C.x) + ` · предупреждений: ${r.diagnose.warn}`);
  return r;
}

function normalizeAccountId(v) {
  const s = String(v || '').trim();
  if (/^\d+$/.test(s)) return 'account' + Number(s);
  return s;
}

function requireStopped() {
  if (fs.existsSync(path.join(DATA, 'server.lock'))) {
    throw new Error('Сначала остановите пульт командой nk stop и дождитесь завершения.');
  }
}

function install(args) {
  execFileSync(process.execPath, [path.join(__dirname, 'install.js'), ...args], { stdio: 'inherit' });
}

function profileList(json) {
  const stored = readJson(path.join(DATA, 'state.json'), {}).agents || {};
  const rows = AGENT_IDS.map(id => {
    const agent = stored[id] || {};
    return { id, name: agent.name || '', authenticated: hasAuth(id), role: agent.role || 'code',
      model: agent.model || null, project: agent.project || path.join(DIRS.projects, id) };
  });
  if (json) return console.log(JSON.stringify(rows, null, 2));
  for (const row of rows) {
    console.log([row.id, row.name || '—', row.authenticated ? 'вход сохранён' : 'нужен вход', row.role, row.model || 'по умолчанию', row.project].join(' · '));
  }
}

async function cmdProfile(rest, flags) {
  const sub = rest[0] || 'list';
  if (sub === 'list') return profileList(flags.json);
  if (sub === 'add') {
    const next = AGENT_IDS.length + 1;
    if (next > require('../core/paths').MAX_ACCOUNTS) throw new Error('Достигнут максимум аккаунтов.');
    if (process.env.NK_ACCOUNTS) throw new Error('Перед добавлением снимите временную настройку NK_ACCOUNTS.');
    if (!fs.existsSync(path.join(DATA, 'state.json'))) throw new Error('Сначала выполните nk install --accounts 1');
    install(['--accounts', String(next), '--yes', '--skip-kilo']);
    console.log('Аккаунт account' + next + ' доступен. Для входа: kilo' + next + ' auth login');
    return;
  }
  const id = normalizeAccountId(rest[1]);
  if (!AGENT_IDS.includes(id)) throw new Error('Укажите номер существующего профиля. Список: nk profile list');
  if (sub === 'edit') {
    const patch = {};
    for (const [key, value] of Object.entries(flags)) {
      if (!['name', 'role', 'project', 'model', 'variant', 'worktree'].includes(key)) throw new Error('Неизвестное поле: ' + key);
      if (key === 'worktree') { patch.worktree = value; continue; }
      if (typeof value !== 'string' || !value.trim()) throw new Error('Укажите значение --' + key);
      patch[key] = value.trim();
    }
    if (!Object.keys(patch).length) throw new Error('Укажите --name, --role, --model, --variant, --project или --[no-]worktree');
    if (patch.role && !['code', 'reviewer', 'tester', 'docs', 'architect', 'fast'].includes(patch.role)) throw new Error('Неизвестная роль: ' + patch.role);
    if (patch.project) patch.project = path.resolve(patch.project);
    if (patch.model === 'default') { patch.model = null; patch.variant = null; }
    await api('/api/agents/' + id, { method: 'PATCH', body: patch });
    console.log('Настройки ' + id + ' сохранены.');
    return;
  }
  if (sub === 'login') {
    execFileSync(process.execPath, [path.join(__dirname, 'kilo.js'), id.slice(7), 'auth', 'login'], { stdio: 'inherit' });
    return;
  }
  if (!['rm', 'remove', 'delete'].includes(sub)) throw new Error('Доступны list, add, edit, login, rm');
  if (process.env.NK_ACCOUNTS) throw new Error('Перед удалением снимите временную настройку NK_ACCOUNTS.');
  if (!flags.yes && !process.stdin.isTTY) throw new Error('Для удаления без диалога требуется --yes. Старшие профили будут перенумерованы.');
  if (!flags.yes) {
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(res => rl.question(`Удалить профиль ${id} безвозвратно (токен и данные)? Старшие профили сдвинутся вниз. [y/N] `, res));
    rl.close();
    if (!/^y(es)?$/i.test(String(answer).trim())) { console.log('Отменено.'); return; }
  }
  try {
    const r = await api('/api/agents/' + encodeURIComponent(id), { method: 'DELETE' });
    console.log(C.g + `Профиль ${r.removed} удалён. Осталось аккаунтов: ${r.count}` + C.x);
    if (r.archive) console.log('Проект сохранён: ' + r.archive);
    if (r.shifted && r.shifted.length) console.log(C.d + 'Сдвинуты: ' + r.shifted.join(', ') + C.x);
    return r;
  } catch (e) {
    if (!/не отвечает|Токен не найден/.test(e.message)) throw e;
    requireStopped();
    // Panel is down: file-level removal (state.json is remapped on disk).
    const profiles = require('../core/profiles');
    const saved = readJson(path.join(DATA, 'state.json'), null);
    if (!saved || !Array.isArray(saved.tasks)) throw new Error('Не удалось проверить список задач. Запустите пульт и повторите удаление.');
    if (saved.tasks.some(t => ['running', 'queued'].includes(t.status) && Number(t.account?.slice(7)) >= Number(id.slice(7)))) {
      throw new Error('Сначала завершите или отмените задачи затронутых профилей.');
    }
    const r = profiles.removeProfile(id);
    try { require('./install-cli').installCli({ quiet: true, count: r.count }); } catch {}
    console.log(C.g + `Профиль ${r.removed} удалён офлайн. Осталось аккаунтов: ${r.count}` + C.x);
    if (r.archive) console.log('Проект сохранён: ' + r.archive);
    if (r.shifted && r.shifted.length) console.log(C.d + 'Сдвинуты: ' + r.shifted.join(', ') + C.x);
    return r;
  }
}

async function cmdUninstall(flags) {
  const { HOME_DIR: homeDir, DIRS: dirs } = require('../core/paths');
  const { removeCliShims, targetDir } = require('./install-cli');
  if (flags.purge && !flags.yes) throw new Error('nk uninstall --purge требует --yes (токены и данные будут удалены)');
  if (flags.purge) requireStopped();
  const r = removeCliShims();
  console.log('Удалены шиммы из ' + r.target + ': ' + (r.removed.length ? r.removed.map(f => path.basename(f)).join(', ') : '— (уже было чисто)'));
  console.log(C.d + 'Строку PATH в shell-rc при необходимости удали вручную (содержит ' + targetDir() + ').' + C.x);
  if (!flags.purge) {
    console.log(C.y + 'Профили и данные сохранены: ' + path.join(homeDir, 'profiles') + ', ' + path.join(homeDir, 'data') + C.x);
    console.log(C.d + 'Полное удаление с токенами: nk uninstall --purge --yes' + C.x);
    return;
  }
  for (const d of [dirs.profiles, dirs.projects, dirs.worktrees, dirs.data]) {
    const resolved = path.resolve(d);
    if (!resolved.startsWith(path.resolve(homeDir) + path.sep)) throw new Error('Отказ: путь вне дома установки: ' + resolved);
    fs.rmSync(resolved, { recursive: true, force: true });
    console.log('Удалено: ' + resolved);
  }
  console.log(C.g + 'Kilohub полностью удалён (код проекта не тронут).' + C.x);
}

function help() {
  console.log(`Kilohub CLI

  nk start                     запустить пульт и открыть браузер
  nk stop                      остановить пульт
  nk status                    состояние аккаунтов, квот, очереди
  nk open <account>            открыть TUI Kilo в Windows Terminal
  nk run --accounts <all|N|1,3,5|account1,account2>  запустить Kilo CLI-сессии аккаунтов напрямую (без хаба/оркестратора)

  nk task "..." [--agents a1,a2] [--role code] [--model kilo/...] [--variant high]
              [--project путь] [--no-worktree] [--orchestrator account1]
  nk queue                     очередь
  nk tasks [--limit 25]        последние задачи
  nk logs <id>                 живой лог задачи
  nk cancel|retry <id>         отменить/повторить задачу

  nk models [--refresh] [--free] [--train] [--json]
  nk models --apply code|reason|fast|review|free [--agents ...]
  nk models --set kilo/provider/model [--variant high] [--agents ...]

  nk mcp list [--agent account1]
  nk mcp apply git,fetch,playwright [--agents ...]
  nk mcp verify [id] [--agent account1]
  nk mcp install uv|playwright
  nk mcp add <id> --command "npx -y пакет" [--url URL]
  nk mcp remove <id>

  nk store [--accounts all|1,2] [--search текст] [--sort name|newest|type]
           [--limit N] [--refresh] [--ids id1,id2] [--yes] [--type mcp|plugins]
           интерактивный магазин MCP (и дополнений) с установкой на аккаунты

  nk quota <account> [--limit 200] [--reset 0] [--offset N] [--adjust N]
                     [--calibrate остаток] [--reset-counter] [--clear]
  nk git <id> [diff|merge|rebase|discard]
  nk sync                      перезаписать конфиги, AGENTS.md, проверить git

  nk doctor [--json]           диагностика установки (Node, Kilo, профили, шиммы)
  nk repair                    починить установку (профили, конфиги, kilo.db, шиммы)
  nk install --accounts N       установить или обновить (пульт остановлен)
  nk profile list [--json]      аккаунты и настройки без токенов
  nk profile add                следующий профиль (после nk stop)
  nk profile login N            войти в Kilo CLI
  nk profile edit N --name Работа --role code --model default --project . --no-worktree
                               изменить поля через работающий пульт
  nk profile rm <accountN|N> [--yes]  удалить профиль (токен+данные), старшие сдвинутся
  nk uninstall [--purge --yes] снять шиммы kilo*; с --purge удалить профили, проекты, worktrees и data
`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const { flags, rest } = parseFlags(argv.slice(1));
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return help();
  if (cmd === 'start') {
    execFileSync(process.execPath, [path.join(ROOT, 'bin', 'launch.js'), ...(flags['no-open'] ? ['--no-open'] : [])],
      { stdio: 'inherit', cwd: ROOT });
    return;
  }
  if (cmd === 'stop') {
    // Stop direct CLI-run accounts first (graceful tree kill, idempotent).
    const stoppedRuns = runner.stopAll();
    for (const k of Object.keys(stoppedRuns)) { if (!stoppedRuns[k]) console.log(C.y + 'Аккаунт ' + k + ' не был запущен — остановка не требуется.' + C.x); }
    try {
      await api('/api/shutdown', { method: 'POST' });
    } catch (e) {
      if (fs.existsSync(path.join(DATA, 'server.lock'))) throw e;
      console.log('Пульт не запущен.');
      return;
    }
    // /api/shutdown acknowledges the request before releasing the instance lock.
    const until = Date.now() + 10000;
    while (fs.existsSync(path.join(DATA, 'server.lock')) || fs.existsSync(SERVER_FILE)) {
      if (Date.now() >= until) throw new Error('Пульт не завершил остановку за 10 секунд.');
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    console.log(C.g + 'Пульт остановлен.' + C.x);
    return;
  }
  if (cmd === 'status') return cmdStatus(flags);
  if (cmd === 'run') return cmdRun(flags, rest);
  if (cmd === 'task') return cmdTask(flags, rest);
  if (cmd === 'queue') return cmdQueue();
  if (cmd === 'tasks') return cmdTasks(flags);
  if (cmd === 'logs') return cmdLogs(rest[0]);
  if (cmd === 'cancel' || cmd === 'retry') return cmdTaskAction(cmd, rest[0]);
  if (cmd === 'open') return cmdOpen(rest[0]);
  if (cmd === 'models') return cmdModels(flags);
  if (cmd === 'mcp') return cmdMcp(flags, rest);
  if (cmd === 'store' || cmd === 'mcp-store') return cmdStore(flags);
  if (cmd === 'quota') return cmdQuota(flags, rest);
  if (cmd === 'doctor') return cmdDoctor(flags);
  if (cmd === 'repair') return cmdRepair();
  if (cmd === 'install') return install(argv.slice(1));
  if (cmd === 'profile') return cmdProfile(rest, flags);
  if (cmd === 'uninstall') return cmdUninstall(flags);
  if (cmd === 'sync') return cmdSync();
  if (cmd === 'git') return cmdGit(flags, rest);
  console.log('Неизвестная команда: ' + cmd + '\n');
  help();
  process.exit(2);
}

main().catch(e => {
  console.error(C.r + 'Ошибка: ' + e.message + C.x);
  process.exit(1);
});
