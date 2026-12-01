'use strict';
/*
 * Уведомления в Telegram.
 * Работают и в соло, и в оркестраторе через хуки жизненного цикла задачи.
 * Любой аккаунт (account1..N) может отправлять сообщения.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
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
  if (s < 60) return s + ' с';
  const m = Math.round(s / 60);
  if (m < 60) return m + ' мин';
  return (m / 60).toFixed(1).replace('.0', '') + ' ч';
}

function formatMessage(event, data) {
  const d = data || {};
  const a = escapeHtml(d.account || '—');
  const t = escapeHtml(d.taskId || '—');
  const templates = {
    [EVENT_TYPES.TASK_DONE]: () => '\u2705 <b>Задача завершена</b>\nАккаунт: ' + a + '\nЗадача: ' + t + '\nДлительность: ' + formatDuration(d.durationMs),
    [EVENT_TYPES.TASK_ERROR]: () => '\u274C <b>Ошибка задачи</b>\nАккаунт: ' + a + '\nЗадача: ' + t + '\nПричина: ' + escapeHtml(d.error || 'неизвестна'),
    [EVENT_TYPES.TASK_NEED_INPUT]: () => '\u2753 <b>Требуется ввод</b>\nАккаунт: ' + a + '\nЗадача: ' + t + '\nПодсказка: ' + escapeHtml(d.prompt || 'ожидается ввод'),
    [EVENT_TYPES.QUOTA_EXHAUSTED]: () => '\u26A0\uFE0F <b>Квота исчерпана</b>\nАккаунт: ' + a + '\nЛимит: ' + escapeHtml(d.limit || '—') + '\nСброс: ' + (d.resetAt ? new Date(d.resetAt).toLocaleString('ru-RU') : 'неизвестно'),
    [EVENT_TYPES.ORCHESTRATOR_STOPPED]: () => '\uD83D\uDED1 <b>Оркестратор остановлен</b>\nПричина: ' + escapeHtml(d.reason || 'неизвестна')
  };
  const fn = templates[event];
  // Unknown events must never dump arbitrary data into the chat.
  return fn ? fn() : '<b>' + escapeHtml(event) + '</b>';
}

function apiBase() {
  return process.env.TG_API_BASE || 'https://api.telegram.org';
}
function fetchImpl() {
  return global.__nkTelegramFetch || fetch;
}

async function callApi(token, method, body) {
  const url = apiBase() + '/bot' + token + '/' + method;
  const safeBody = body && typeof body.text === 'string' ? { ...body, text: redact(body.text) } : body;
  const res = await fetchImpl()(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: safeBody ? JSON.stringify(safeBody) : undefined,
    signal: AbortSignal.timeout(10000)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const err = new Error('HTTP ' + res.status);
    err.status = res.status;
    err.retryAfter = json && json.parameters && json.parameters.retry_after;
    err.description = json && json.description;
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
    setStatus({ ok: true, at: Date.now(), account: account || 'all' });
    return { ok: true };
  } catch (e) {
    const msg = 'HTTP ' + (e.status || '?') + (e.description ? ': ' + e.description : '');
    log.warn('Telegram send failed: ' + msg);
    setStatus({ ok: false, at: Date.now(), error: msg });
    return { ok: false, error: msg, status: e.status, retryAfter: e.retryAfter };
  }
}

function setStatus(status) {
  try {
    const cfg = loadConfig();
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
    (item.count > 1 ? '\n\n\u21BB Повторов за 30 с: ' + (item.count - 1) : '');
  doSend(item.event, item.data, text);
}

function notify(event, data) {
  const cfg = loadConfig();
  if (!cfg.enabled || cfg.events[event] === false) return;
  const key = aggregateKey(event, data);
  const windowMs = Math.max(100, Number(cfg.debounceMs) || AGGREGATE_WINDOW_MS);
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
    if (item && item.nextAt) retryQueue.push(item);
  }
}
function saveRetries() {
  try {
    const cfg = loadConfig();
    cfg.retryQueue = retryQueue.slice(0, 50);
    saveConfig(cfg);
  } catch {}
}

async function doSend(event, data, textOverride) {
  const text = textOverride || formatMessage(event, data);
  const r = await sendTelegram(text, data && data.account);
  if (!r.ok) {
    const delay = r.retryAfter
      ? Math.min(Number(r.retryAfter) * 1000, 60000) + 300
      : 5000 * Math.pow(2, 1);
    retryQueue.push({ event, data: data || {}, attempt: 1, nextAt: Date.now() + delay });
    saveRetries();
  }
}

function processRetryQueue() {
  loadRetries();
  const now = Date.now();
  while (retryQueue.length && retryQueue[0].nextAt <= now) {
    const item = retryQueue.shift();
    saveRetries();
    sendTelegram(formatMessage(item.event, item.data), item.data.account).then(r => {
      if (!r.ok && item.attempt < 3) {
        const delay = r.retryAfter
          ? Math.min(Number(r.retryAfter) * 1000, 60000) + 300
          : Math.pow(2, item.attempt) * 5000;
        retryQueue.push({ ...item, attempt: item.attempt + 1, nextAt: Date.now() + delay });
      } else if (!r.ok) {
        log.error('Telegram retry exhausted: ' + item.event);
      }
      saveRetries();
    });
  }
}

setInterval(processRetryQueue, 5000).unref();

function configuredAccounts(cfg) {
  return Object.keys(cfg.botTokens || {}).filter(acc => !!cfg.botTokens[acc]);
}

async function testTelegram(account) {
  if (!account) return testAllTelegram();
  return sendTelegram('\uD83E\uDDEA <b>Тест</b> ' + account + ': отправлено через бота этого аккаунта', account);
}

async function testAllTelegram() {
  const accounts = configuredAccounts(loadConfig());
  const results = [];
  for (const acc of accounts) {
    const r = await sendTelegram('\uD83E\uDDEA <b>Тест</b> ' + acc + ': бот работает', acc);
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
  if (env.TG_CHAT_ID && !cfg.chatId) { cfg.chatId = env.TG_CHAT_ID; imported = true; }
  if (env.TG_ADMIN_ID && !cfg.adminId) { cfg.adminId = env.TG_ADMIN_ID; imported = true; }
  if (!cfg.botTokens) cfg.botTokens = {};
  for (const acc of AGENT_IDS) {
    if (env[acc] && cfg.botTokens[acc] !== env[acc]) {
      cfg.botTokens[acc] = env[acc]; imported = true;
    }
  }
  if (!cfg.botToken) {
    for (const acc of AGENT_IDS) {
      if (env[acc]) { cfg.botToken = env[acc]; break; }
    }
  }
  if (imported) saveConfig(cfg);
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

function updateConfig(patch) {
  const cfg = loadConfig();
  const p = patch || {};
  const next = { ...cfg, ...p };
  // A masked value in the request means "keep the existing secret".
  if (p.botTokens) {
    next.botTokens = { ...(cfg.botTokens || {}) };
    for (const [acc, val] of Object.entries(p.botTokens)) {
      if (!val || val === '••••••••') continue;
      if (looksLikeTestToken(val)) {
        throw new Error('Отклонён тестовый токен для ' + acc + ' — используй реальный токен бота');
      }
      next.botTokens[acc] = val;
    }
  }
  saveConfig(next);
  return publicConfig();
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
  publicConfig,
  flushAll: () => { for (const key of Array.from(aggregates.keys())) flushAggregate(key); }
};
