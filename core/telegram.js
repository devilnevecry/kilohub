'use strict';
// Per-account Telegram notifications for task lifecycle events.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DIRS, AGENT_IDS } = require('./paths');
const { readJson, writeJson, redact } = require('./util');
const log = require('./log');

const TELEGRAM_FILE = path.join(DIRS.data, 'telegram.json');

const EVENT_TYPES = {
  TASK_DONE: 'task_done',
  TASK_ERROR: 'task_error',
  TASK_NEED_INPUT: 'task_need_input',
  QUOTA_EXHAUSTED: 'quota_exhausted',
  ORCHESTRATOR_STOPPED: 'orchestrator_stopped'
};

const AGGREGATE_WINDOW_MS = 30000;

function defaultConfig() {
  return {
    enabled: false,
    botToken: '',
    botTokens: {},
    chatId: '',
    adminId: '',
    commandsEnabled: false,
    includeDetails: false,
    commandOffset: 0,
    commandsSince: 0,
    commandStatus: null,
    events: Object.values(EVENT_TYPES).reduce((acc, k) => { acc[k] = true; return acc; }, {}),
    debounceMs: AGGREGATE_WINDOW_MS,
    lastStatus: null
  };
}

function loadConfig() {
  return { ...defaultConfig(), ...readJson(TELEGRAM_FILE, {}) };
}

function saveConfig(cfg) {
  writeJson(TELEGRAM_FILE, cfg);
}

// Public config never contains secrets. Only presence flags and masks.
function publicConfig() {
  const cfg = loadConfig();
  const tokens = {};
  for (const [acc, tok] of Object.entries(cfg.botTokens || {})) {
    tokens[acc] = tok ? '••••••••' : null;
  }
  return {
    enabled: !!cfg.enabled,
    hasToken: !!cfg.botToken || Object.keys(cfg.botTokens || {}).some(k => !!cfg.botTokens[k]),
    botTokens: tokens,
    hasChatId: !!cfg.chatId,
    chatIdSet: !!cfg.chatId,
    adminIdSet: !!cfg.adminId,
    primaryTokenSet: !!cfg.botToken,
    commandsEnabled: !!cfg.commandsEnabled,
    includeDetails: !!cfg.includeDetails,
    commandStatus: cfg.commandStatus || null,
    events: cfg.events,
    debounceMs: cfg.debounceMs || AGGREGATE_WINDOW_MS,
    lastStatus: cfg.lastStatus || null
  };
}

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatDuration(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + ' s';
  const m = Math.round(s / 60);
  if (m < 60) return m + ' min';
  return (m / 60).toFixed(1).replace('.0', '') + ' h';
}

function formatMessage(event, data) {
  const d = data || {};
  const a = escapeHtml(d.account || '—');
  const t = escapeHtml(d.taskId || '—');
  const templates = {
    [EVENT_TYPES.TASK_DONE]: () => '\u2705 <b>Task completed</b>\nAccount: ' + a + '\nNew task: ' + t + '\nDuration: ' + formatDuration(d.durationMs),
    [EVENT_TYPES.TASK_ERROR]: () => '\u274C <b>Task failed</b>\nAccount: ' + a + '\nNew task: ' + t + '\nReason: ' + escapeHtml(d.error || 'see local dashboard'),
    [EVENT_TYPES.TASK_NEED_INPUT]: () => '\u2753 <b>Input required</b>\nAccount: ' + a + '\nNew task: ' + t + '\nHint: ' + escapeHtml(d.prompt || 'see local dashboard'),
    [EVENT_TYPES.QUOTA_EXHAUSTED]: () => '\u26A0\uFE0F <b>Quota exhausted</b>\nAccount: ' + a + '\nLimit: ' + escapeHtml(d.limit || '—') + '\nReset: ' + (d.resetAt ? new Date(d.resetAt).toLocaleString('en-US') : 'unknown'),
    [EVENT_TYPES.ORCHESTRATOR_STOPPED]: () => '\uD83D\uDED1 <b>Orchestrator stopped</b>\nReason: ' + escapeHtml(d.reason || 'see local dashboard')
  };
  const fn = templates[event];
  // Unknown events must never dump arbitrary data into the chat.
  return fn ? fn() : '<b>' + escapeHtml(event) + '</b>';
}

function apiBase() {
  const override = process.env.TG_API_BASE;
  if (!override) {
    if (process.env.NK_FAKE_KILO === '1' || process.env.NK_FAKE_MODELS === '1') throw new Error('Fake mode requires an explicit loopback Telegram transport');
    return 'https://api.telegram.org';
  }
  // A test transport is never allowed to forward real bot credentials.
  const u = new URL(override);
  if (process.env.NK_FAKE_KILO === '1' && u.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return u.origin;
  throw new Error('TG_API_BASE is a loopback-only test setting');
}
function fetchImpl() {
  return global.__nkTelegramFetch || fetch;
}

async function callApi(token, method, body, timeout = 10000) {
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(token)) throw Object.assign(new Error('Invalid bot token'), { status: 400 });
  const url = apiBase() + '/bot' + token + '/' + method;
  const safeBody = body && typeof body.text === 'string' ? { ...body, text: redact(body.text).slice(0, 4000) } : body;
  let res;
  try {
    res = await fetchImpl()(url, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: safeBody ? JSON.stringify(safeBody) : undefined,
      signal: AbortSignal.timeout(timeout)
    });
  } catch { throw Object.assign(new Error('Telegram connection failed'), { transient: true }); }
  let json = null;
  try { json = await res.json(); } catch {}
  if (!res.ok || !json || json.ok !== true) {
    const status = Number(json && json.error_code) || res.status || 0;
    const err = new Error('Telegram HTTP ' + status);
    err.status = status;
    err.retryAfter = json && json.parameters && json.parameters.retry_after;
    // API descriptions and request URLs may contain secrets. Don't persist them.
    throw err;
  }
  return json;
}

async function sendTelegram(text, account) {
  const cfg = loadConfig();
  const token = (account && cfg.botTokens && cfg.botTokens[account]) || cfg.botToken;
  if (!cfg.enabled || !token || !cfg.chatId) return { ok: false, error: 'Telegram not configured' };
  try {
    await callApi(token, 'sendMessage', {
      chat_id: cfg.chatId, text, parse_mode: 'HTML', disable_web_page_preview: true
    });
    setStatus({ ok: true, at: Date.now(), account: account || 'all' },routeSignature(cfg));
    return { ok: true };
  } catch (e) {
    const msg = e.status ? 'HTTP ' + e.status : 'Telegram connection failed';
    log.warn('Telegram send failed: ' + msg);
    setStatus({ ok: false, at: Date.now(), error: msg },routeSignature(cfg));
    return { ok: false, error: msg, status: e.status, retryAfter: e.retryAfter, transient: !!e.transient };
  }
}

function routeSignature(cfg) { return crypto.createHash('sha256').update(JSON.stringify([cfg.chatId,cfg.botToken,cfg.botTokens,cfg.includeDetails])).digest('hex'); }

function setStatus(status, route) {
  try {
    const cfg = loadConfig();
    if (route && routeSignature(cfg)!==route) return;
    cfg.lastStatus = status;
    saveConfig(cfg);
  } catch {}
}

/* --- Aggregation: one message per event+account per 30s, with a counter --- */
const aggregates = new Map(); // key -> {event, data, count, firstAt, timer}

function aggregateKey(event, data) {
  return event + ':' + ((data && data.account) || 'global');
}

function flushAggregate(key) {
  const item = aggregates.get(key);
  if (!item) return;
  aggregates.delete(key);
  const text = formatMessage(item.event, item.data) +
    (item.count > 1 ? '\n\n\u21BB Repeats in 30 s: ' + (item.count - 1) : '');
  doSend(item.event, item.data, text);
}

function safeEventData(data, details) {
  const d = data || {};
  const out = {};
  for (const key of ['account', 'taskId', 'durationMs', 'limit', 'resetAt']) {
    if (d[key] !== undefined) out[key] = typeof d[key] === 'string' ? redact(d[key]).slice(0, 100) : d[key];
  }
  if (details) for (const key of ['error', 'reason', 'prompt']) {
    if (d[key]) out[key] = redact(String(d[key])).slice(0, 400);
  }
  return out;
}

function notify(event, data) {
  const cfg = loadConfig();
  if (!cfg.enabled || !Object.values(EVENT_TYPES).includes(event) || cfg.events[event] === false) return;
  data = safeEventData(data, cfg.includeDetails);
  const key = aggregateKey(event, data);
  const windowMs = Math.max(100, Math.min(300000, Number(cfg.debounceMs) || AGGREGATE_WINDOW_MS));
  const now = Date.now();
  const item = aggregates.get(key);
  if (item) {
    item.count++;
    item.data = data; // keep the latest sample
    return;
  }
  aggregates.set(key, { event, data, count: 1, firstAt: now, timer: null });
  const timer = setTimeout(() => flushAggregate(key), windowMs);
  timer.unref();
  aggregates.get(key).timer = timer;
}

/* --- Persistent retry queue with 429 retry_after support --- */
const retryQueue = [];
let retryLoaded = false;

function loadRetries() {
  if (retryLoaded) return;
  retryLoaded = true;
  const cfg = loadConfig();
  for (const item of (cfg.retryQueue || [])) {
    if (item && item.nextAt && item.route===routeSignature(cfg) && Object.values(EVENT_TYPES).includes(item.event)) retryQueue.push({ ...item, data: safeEventData(item.data, cfg.includeDetails) });
  }
}
function saveRetries() {
  try {
    const cfg = loadConfig();
    cfg.retryQueue = retryQueue.sort((a,b) => a.nextAt-b.nextAt).slice(0, 50);
    saveConfig(cfg);
  } catch {}
}

function shouldRetry(result) {
  return !!(result.transient || result.status === 429 || result.status >= 500);
}

function nextRetry(result, attempt) {
  const delay = result.retryAfter !== null && result.retryAfter !== undefined
    ? Math.max(0, Number(result.retryAfter) || 0) * 1000 + 300
    : Math.min(60000, 5000 * Math.pow(2, attempt));
  return Date.now() + delay;
}

async function doSend(event, data, textOverride) {
  const cfg = loadConfig();
  if (!cfg.enabled || cfg.events[event] === false) return;
  const text = textOverride || formatMessage(event, data);
  const r = await sendTelegram(text, data && data.account);
  if (!r.ok && shouldRetry(r) && routeSignature(loadConfig())===routeSignature(cfg)) {
    loadRetries();
    retryQueue.push({ event, route:routeSignature(cfg), data: safeEventData(data, cfg.includeDetails), attempt: 1, nextAt: nextRetry(r,1) });
    saveRetries();
  }
}

let processingRetries = false;
async function processRetryQueue() {
  if (processingRetries) return;
  processingRetries = true;
  try {
    loadRetries();
    retryQueue.sort((a,b) => a.nextAt-b.nextAt);
    const cfg = loadConfig();
    if (!cfg.enabled) { if (retryQueue.length) { retryQueue.length = 0; saveRetries(); } return; }
    // Persist dequeue AFTER processing: transient failure survives restart.
    while (retryQueue.length && retryQueue[0].nextAt <= Date.now()) {
      const item = retryQueue.shift();
      if (loadConfig().events[item.event] === false || item.route!==routeSignature(loadConfig())) { saveRetries(); continue; }
      const r = await sendTelegram(formatMessage(item.event, item.data), item.data.account);
      if (!r.ok && shouldRetry(r) && item.attempt < 3 && item.route===routeSignature(loadConfig())) {
        retryQueue.push({ ...item, attempt: item.attempt + 1, nextAt: nextRetry(r,item.attempt+1) });
      }
      saveRetries();
      retryQueue.sort((a,b) => a.nextAt-b.nextAt);
    }
  } finally { processingRetries = false; }
}

setInterval(() => processRetryQueue().catch(() => {}), 1000).unref();

function configuredAccounts(cfg) {
  return Object.keys(cfg.botTokens || {}).filter(acc => AGENT_IDS.includes(acc) && !!cfg.botTokens[acc]);
}

async function testTelegram(account) {
  if (!account) return testAllTelegram();
  if (!AGENT_IDS.includes(account)) return { ok: false, error: 'Unknown account' };
  return sendTelegram('\uD83E\uDDEA <b>Test</b> ' + account + ': sent by this account bot', account);
}

async function testAllTelegram() {
  const cfg = loadConfig();
  const accounts = configuredAccounts(cfg);
  if (!accounts.length && cfg.botToken) { const r=await sendTelegram('<b>Kilohub test</b>',null);return {ok:r.ok,results:[{account:'primary',ok:r.ok,error:r.error||null}]}; }
  const results = [];
  for (const acc of accounts) {
    const r = await sendTelegram('\uD83E\uDDEA <b>Test</b> ' + acc + ': bot working', acc);
    results.push({ account: acc, ok: !!r.ok, error: r.error || null });
  }
  return { ok: results.length > 0 && results.every(r => r.ok), results };
}

/* --- Import from kilo-hub (.env): account1..5 + TG_CHAT_ID/TG_ADMIN_ID --- */
function findKiloHubEnv() {
  const candidates = [];
  if (process.env.KILO_HUB_HOME) candidates.push(path.join(process.env.KILO_HUB_HOME, '.env'));
  const home = os.homedir();
  candidates.push(path.join(home, 'Documents', 'GitHub', 'kilo-hub', '.env'));
  candidates.push(path.join(home, 'kilo-hub', '.env'));
  for (const p of candidates) if (p && fs.existsSync(p)) return p;
  return null;
}

function parseEnv(text) {
  const env = {};
  for (const line of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const i = trimmed.indexOf('=');
    if (i === -1) continue;
    const key = trimmed.slice(0, i).trim();
    let val = trimmed.slice(i + 1).trim().replace(/\s+#.*$/, '').replace(/^['"]|['"]$/g, '');
    if (/^PASTE_/i.test(val)) continue; // placeholder from .env.example
    env[key] = val;
  }
  return env;
}

function importFromKiloHub() {
  const envPath = findKiloHubEnv();
  if (!envPath) return { ok: false, error: 'kilo-hub .env not found' };
  const env = parseEnv(fs.readFileSync(envPath, 'utf8'));
  const cfg = loadConfig();
  let imported = false;
  if (validChat(env.TG_CHAT_ID) && !cfg.chatId) { cfg.chatId = env.TG_CHAT_ID; imported = true; }
  if (validChat(env.TG_ADMIN_ID) && !String(env.TG_ADMIN_ID).startsWith('-') && !cfg.adminId) { cfg.adminId = env.TG_ADMIN_ID; imported = true; }
  if (!cfg.botTokens) cfg.botTokens = {};
  for (const acc of AGENT_IDS) {
    if (validToken(env[acc]) && !looksLikeTestToken(env[acc]) && !cfg.botTokens[acc]) {
      cfg.botTokens[acc] = env[acc]; imported = true;
    }
  }
  if (!cfg.botToken) {
    for (const acc of AGENT_IDS) {
      if (validToken(env[acc]) && !looksLikeTestToken(env[acc])) { cfg.botToken = env[acc]; imported = true; break; }
    }
  }
  if (imported) { clearDeliveryQueue(); cfg.retryQueue=[]; saveConfig(cfg); }
  return {
    ok: true, imported,
    hasToken: !!cfg.botToken,
    hasChatId: !!cfg.chatId,
    accounts: configuredAccounts(cfg)
  };
}

function getConfig() { return publicConfig(); }

// Never let test fixtures leak into the real Telegram config.
function looksLikeTestToken(value) {
  return /^(999999:|TEST_|sk-ui-|FAKE_)/i.test(String(value || ''));
}

function validToken(value) {
  return /^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(String(value || ''));
}
function validChat(value) { return /^-?\d{1,20}$/.test(String(value || '')); }
function clearDeliveryQueue() {
  for (const item of aggregates.values()) clearTimeout(item.timer);
  aggregates.clear();
  retryQueue.length = 0;
  retryLoaded = true;
}
function updateConfig(patch) {
  const cfg = loadConfig();
  const p = patch || {};
  const next = { ...cfg, botTokens: { ...(cfg.botTokens || {}) }, events: { ...cfg.events } };
  for (const field of ['enabled','commandsEnabled','includeDetails']) {
    if (Object.hasOwn(p,field)) {
      if (typeof p[field] !== 'boolean') throw new Error(field + ' must be true or false');
      next[field] = p[field];
    }
  }
  for (const field of ['chatId','adminId']) {
    if (!Object.hasOwn(p,field) || p[field] === '••••••••') continue;
    const value = String(p[field] || '').trim();
    if (value && (!validChat(value) || (field === 'adminId' && value.startsWith('-')))) throw new Error('Invalid ' + field);
    next[field] = value;
  }
  const tokenUpdate = (value, label) => {
    if (looksLikeTestToken(value)) throw new Error('Rejected test token for ' + label + ' — use a real bot token');
    if (value !== null && value !== '' && !validToken(value)) throw new Error('Invalid bot token for ' + label);
    return String(value || '');
  };
  if (Object.hasOwn(p,'botToken') && p.botToken !== '••••••••') next.botToken = tokenUpdate(p.botToken,'primary');
  if (p.botTokens !== undefined) {
    if (!p.botTokens || typeof p.botTokens !== 'object' || Array.isArray(p.botTokens)) throw new Error('Invalid bot tokens');
    for (const [acc,val] of Object.entries(p.botTokens)) {
      if (!AGENT_IDS.includes(acc)) throw new Error('Unknown account: ' + acc);
      if (val === '••••••••') continue;
      next.botTokens[acc] = tokenUpdate(val,acc);
    }
  }
  if (p.events !== undefined) {
    for (const k of Object.values(EVENT_TYPES)) if (Object.hasOwn(p.events,k)) {
      if (typeof p.events[k] !== 'boolean') throw new Error('Invalid event option');
      next.events[k] = p.events[k];
    }
  }
  if (Object.hasOwn(p,'debounceMs')) {
    const n = Number(p.debounceMs);
    if (!Number.isFinite(n) || n < 100 || n > 300000) throw new Error('Grouping window must be 100–300000 ms');
    next.debounceMs = n;
  }
  if (next.enabled && (!validChat(next.chatId) || ![next.botToken,...Object.values(next.botTokens)].some(validToken))) {
    throw new Error('Set a valid chat ID and at least one bot token before enabling notifications');
  }
  if (next.commandsEnabled && (!validToken(next.botToken) || !validChat(next.chatId) || !validChat(next.adminId))) {
    throw new Error('Commands require the primary bot token, chat ID and admin ID');
  }
  const destinationChanged = cfg.chatId !== next.chatId || cfg.botToken !== next.botToken ||
    JSON.stringify(cfg.botTokens) !== JSON.stringify(next.botTokens);
  if (destinationChanged || !next.enabled || cfg.includeDetails !== next.includeDetails) {
    clearDeliveryQueue();
    next.retryQueue = [];
  }
  if (destinationChanged || cfg.adminId !== next.adminId || cfg.commandsEnabled !== next.commandsEnabled) {
    next.commandOffset = 0;
    next.commandsSince = Date.now();
    next.commandStatus = null;
  }
  saveConfig(next);
  return publicConfig();
}

// Private panel-only polling state. Never expose token or numeric IDs to dashboard views.
function invalidateRouting() {
  clearDeliveryQueue();
  const cfg=loadConfig(); cfg.retryQueue=[]; cfg.commandOffset=0; cfg.commandsSince=Date.now(); cfg.commandStatus=null;
  saveConfig(cfg);
}
function controlConfig() { return loadConfig(); }
function saveControlState(patch) {
  const cfg = loadConfig();
  for (const key of ['commandOffset','commandStatus']) if (Object.hasOwn(patch,key)) cfg[key] = patch[key];
  saveConfig(cfg);
}

module.exports = {
  EVENT_TYPES,
  AGGREGATE_WINDOW_MS,
  notify,
  formatMessage,
  sendTelegram,
  testTelegram,
  testAllTelegram,
  importFromKiloHub,
  getConfig,
  updateConfig,
  publicConfig, callApi, controlConfig, saveControlState, processRetryQueue, invalidateRouting,
  flushAll: () => { for (const key of Array.from(aggregates.keys())) flushAggregate(key); }
};
