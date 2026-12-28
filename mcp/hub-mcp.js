#!/usr/bin/env node
'use strict';
// Local MCP bridge. Read the token from NK_TOKEN_FILE so it stays out of CLI configuration.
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
  if (!t) throw new Error('Hub token missing: ' + TOKEN_FILE);
  const res = await fetch(API + pathname, {
    method: (opts && opts.method) || 'GET',
    headers: {
      'X-NK-Token': t,
      'X-NK-Agent': AGENT,
      ...(process.env.NK_TASK_ID ? { 'X-NK-Task': process.env.NK_TASK_ID } : {}),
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
    description: 'List Kilohub accounts: status, model, project, quota and queue. Check before delegation.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'quota',
    description: 'Account quota: usage, limit, balance, percentage, reset and limit status.',
    inputSchema: {
      type: 'object',
      properties: { account: { type: 'string', description: 'account1..accountN; defaults to current' } },
      additionalProperties: false
    }
  },
  {
    name: 'delegate',
    description: 'Delegate a task to other accounts. Defaults to all except the caller. Returns task IDs; retrieve results with hub_wait/hub_result.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Complete standalone task for another agent' },
        accounts: { type: 'array', items: { type: 'string' }, description: 'List account1..accountN' },
        role: { type: 'string', description: 'Agent or mode: code, reviewer, tester, docs, architect, fast' },
        model: { type: 'string', description: 'Model format kilo/provider/model (optional)' },
        variant: { type: 'string', description: 'Reasoning variant (optional)' },
        project: { type: 'string', description: 'Absolute project path (optional)' },
        worktree: { type: 'boolean', description: 'Isolate in git worktree (default true)' },
        wait: { type: 'boolean', description: 'Wait for completion (default false)' },
        timeout_sec: { type: 'number', description: 'Wait timeout if wait=true (default 300)' }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'wait',
    description: 'Wait for task completion (up to 300 seconds) and return status, output and diff.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        timeout_sec: { type: 'number', description: 'Default 120, maximum 300' }
      },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'result',
    description: 'Get current status, output and diff for task by id.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
      additionalProperties: false
    }
  },
  {
    name: 'cancel',
    description: 'Cancel or dequeue task.',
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
    if (!a.prompt || !String(a.prompt).trim()) throw new Error('prompt required');
    const body = {
      prompt: String(a.prompt),
      accounts: Array.isArray(a.accounts) ? a.accounts : undefined,
      role: a.role, model: a.model, variant: a.variant, project: a.project,
      worktree: a.worktree
    };
    const created = await api('/api/hub/delegate', { method: 'POST', body });
    if (a.wait && created.tasks && created.tasks.length) {
      const timeout = Math.min(300, Math.max(10, Number(a.timeout_sec) || 300));
      const results = await Promise.all(created.tasks.map(async t => {
        try {
          return await api('/api/hub/wait?id=' + encodeURIComponent(t.id) + '&timeout=' + timeout * 1000, { timeout: (timeout + 15) * 1000 });
        } catch (e) { return { id: t.id, error: e.message }; }
      }));
      return textResult({ created, results });
    }
    return textResult(created);
  }
  if (name === 'wait') {
    if (!a.task_id) throw new Error('task_id required');
    const timeout = Math.min(300, Math.max(5, Number(a.timeout_sec) || 120));
    return textResult(await api('/api/hub/wait?id=' + encodeURIComponent(a.task_id) + '&timeout=' + timeout * 1000, { timeout: (timeout + 15) * 1000 }));
  }
  if (name === 'result') {
    if (!a.task_id) throw new Error('task_id required');
    return textResult(await api('/api/hub/result?id=' + encodeURIComponent(a.task_id)));
  }
  if (name === 'cancel') {
    if (!a.task_id) throw new Error('task_id required');
    return textResult(await api('/api/hub/cancel', { method: 'POST', body: { id: a.task_id } }));
  }
  throw new Error('Unknown tool: ' + name);
}

async function handle(msg) {
  if (!msg || msg.jsonrpc !== '2.0') return;
  const id = msg.id;
  const method = msg.method;
  if (id === undefined) return;
  if (method === 'initialize') {
    return ok(id, {
      protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(msg.params && msg.params.protocolVersion) ? msg.params.protocolVersion : '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'kilohub-hub', version: '1.0.0' }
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
      process.stderr.write('kilohub-hub: ' + (e && e.message ? e.message : e) + '\n');
      return ok(id, { content: [{ type: 'text', text: 'Error: ' + (e && e.message ? e.message : e) }], isError: true });
    }
  }
  if (method === 'shutdown') { ok(id, {}); setTimeout(() => process.exit(0), 50); return; }
  if (id !== undefined) rpcError(id, -32601, 'Method not found: ' + method);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  if (buf.length > 1024 * 1024) { buf = ''; rpcError(null, -32700, 'Message too large'); return; }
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
process.stderr.write('kilohub-hub ready: ' + API + ' agent=' + AGENT + '\n');
