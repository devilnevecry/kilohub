#!/usr/bin/env node
'use strict';
/*
 * NEWkilo hub MCP — stdio JSON-RPC сервер.
 * Даёт агенту-оркестратору доступ к другим аккаунтам пульта.
 * Токен читается из файла (NK_TOKEN_FILE), в конфиг Kilo не попадает.
 */
const fs = require('fs');

const API = (process.env.NK_API || 'http://127.0.0.1:4577').replace(/\/+$/, '');
const AGENT = process.env.NK_AGENT || '';
const TOKEN_FILE = process.env.NK_TOKEN_FILE || '';

function token() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); }
  catch { return ''; }
}

function send(obj) {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch {}
}

function ok(id, result) { send({ jsonrpc: '2.0', id, result }); }
function rpcError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function api(pathname, opts) {
  const t = token();
  if (!t) throw new Error('Токен пульта не найден: ' + TOKEN_FILE);
  const res = await fetch(API + pathname, {
    method: (opts && opts.method) || 'GET',
    headers: {
      'X-NK-Token': t,
      'X-NK-Agent': AGENT,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout((opts && opts.timeout) || 120000)
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 1000) }; }
  if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
  return data;
}

function textResult(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

const TOOLS = [
  {
    name: 'list_agents',
    description: 'Список аккаунтов NEWkilo: статус, модель, проект, квота, очередь. Используй перед делегированием.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'quota',
    description: 'Квота аккаунта: использовано/лимит, остаток, процент, время сброса, статус limit.',
    inputSchema: {
      type: 'object',
      properties: { account: { type: 'string', description: 'account1..accountN; по умолчанию текущий' } },
      additionalProperties: false
    }
  },
  {
    name: 'delegate',
    description: 'Делегировать задачу другим аккаунтам. По умолчанию все аккаунты, кроме текущего. Возвращает id задач; результат забери через hub_wait/hub_result.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Полное самодостаточное задание для другого агента' },
        accounts: { type: 'array', items: { type: 'string' }, description: 'Список account1..accountN' },
        role: { type: 'string', description: 'Агент/режим: code, reviewer, tester, docs, architect, fast' },
        model: { type: 'string', description: 'Модель в формате kilo/provider/model (необязательно)' },
        variant: { type: 'string', description: 'Вариант reasoning (необязательно)' },
        project: { type: 'string', description: 'Абсолютный путь к проекту (необязательно)' },
        worktree: { type: 'boolean', description: 'Изолировать в git worktree (по умолчанию true)' },
        wait: { type: 'boolean', description: 'Дождаться завершения (по умолчанию false)' },
        timeout_sec: { type: 'number', description: 'Таймаут ожидания, если wait=true (по умолчанию 300)' }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'wait',
    description: 'Ждать завершения задачи (до 300 секунд) и вернуть статус, вывод и diff.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        timeout_sec: { type: 'number', description: 'По умолчанию 120, максимум 300' }
      },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'result',
    description: 'Получить текущий статус, вывод и diff задачи по id.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'cancel',
    description: 'Отменить задачу или убрать её из очереди.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
      additionalProperties: false
    }
  }
];

async function callTool(name, args) {
  const a = args || {};
  if (name === 'list_agents') return textResult(await api('/api/hub/agents'));
  if (name === 'quota') return textResult(await api('/api/hub/quota' + (a.account ? '?account=' + encodeURIComponent(a.account) : '')));
  if (name === 'delegate') {
    if (!a.prompt || !String(a.prompt).trim()) throw new Error('prompt обязателен');
    const body = {
      prompt: String(a.prompt),
      accounts: Array.isArray(a.accounts) ? a.accounts : undefined,
      role: a.role, model: a.model, variant: a.variant, project: a.project,
      worktree: a.worktree
    };
    const created = await api('/api/hub/delegate', { method: 'POST', body });
    if (a.wait && created.tasks && created.tasks.length) {
      const timeout = Math.min(300, Math.max(10, Number(a.timeout_sec) || 300));
      const results = [];
      for (const t of created.tasks) {
        try {
          results.push(await api('/api/hub/wait?id=' + encodeURIComponent(t.id) + '&timeout=' + timeout * 1000, { timeout: (timeout + 15) * 1000 }));
        } catch (e) { results.push({ id: t.id, error: e.message }); }
      }
      return textResult({ created, results });
    }
    return textResult(created);
  }
  if (name === 'wait') {
    if (!a.task_id) throw new Error('task_id обязателен');
    const timeout = Math.min(300, Math.max(5, Number(a.timeout_sec) || 120));
    return textResult(await api('/api/hub/wait?id=' + encodeURIComponent(a.task_id) + '&timeout=' + timeout * 1000, { timeout: (timeout + 15) * 1000 }));
  }
  if (name === 'result') {
    if (!a.task_id) throw new Error('task_id обязателен');
    return textResult(await api('/api/hub/result?id=' + encodeURIComponent(a.task_id)));
  }
  if (name === 'cancel') {
    if (!a.task_id) throw new Error('task_id обязателен');
    return textResult(await api('/api/hub/cancel', { method: 'POST', body: { id: a.task_id } }));
  }
  throw new Error('Неизвестный инструмент: ' + name);
}

async function handle(msg) {
  if (!msg || msg.jsonrpc !== '2.0') return;
  const id = msg.id;
  const method = msg.method;
  if (method === 'initialize') {
    return ok(id, {
      protocolVersion: (msg.params && msg.params.protocolVersion) || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'newkilo-hub', version: '1.0.0' }
    });
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') return ok(id, {});
  if (method === 'tools/list') return ok(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    try {
      const result = await callTool(name, args);
      return ok(id, result);
    } catch (e) {
      process.stderr.write('newkilo-hub: ' + (e && e.message ? e.message : e) + '\n');
      return ok(id, { content: [{ type: 'text', text: 'Ошибка: ' + (e && e.message ? e.message : e) }], isError: true });
    }
  }
  if (method === 'shutdown') { ok(id, {}); setTimeout(() => process.exit(0), 50); return; }
  if (id !== undefined) rpcError(id, -32601, 'Method not found: ' + method);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg).catch(e => {
      if (msg && msg.id !== undefined) rpcError(msg.id, -32603, e.message);
    });
  }
});
process.stdin.on('end', () => process.exit(0));
process.stderr.write('newkilo-hub ready: ' + API + ' agent=' + AGENT + '\n');
