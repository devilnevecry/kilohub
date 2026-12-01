'use strict';
/*
 * Провайдеры LLM для аккаунтов.
 * Ключи шифруются AES-256-GCM и хранятся отдельно от метаданных.
 * Мастер-ключ лежит вне проекта (APPDATA / Library / .config) — файловое
 * шифрование защищает от случайной утечки файлов данных, НЕ от локального
 * злоязычника с доступом к профилю пользователя.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DIRS, AGENT_IDS, ensureDirs } = require('./paths');
const { readJson, writeJson, ensureDir } = require('./util');
const log = require('./log');

const PROVIDERS_FILE = path.join(DIRS.data, 'providers.json');
const KEYS_DIR = path.join(DIRS.data, 'keys');

// Provider bindings are not part of 1.0.0. The implementation is kept behind
// NK_ENABLE_PROVIDERS=1 for a future release; when disabled, no API keys may be
// written and all provider APIs are closed.
function enabled() { return process.env.NK_ENABLE_PROVIDERS === '1'; }
function assertEnabled() {
  if (!enabled()) throw new Error('Провайдеры отключены в этой версии');
}

let masterKey = null;

function masterKeyPath() {
  // Tests must never mutate the real user's master key.
  if (process.env.NK_MASTER_KEY_FILE) return path.resolve(process.env.NK_MASTER_KEY_FILE);
  if (process.env.NK_HOME) return path.join(path.resolve(process.env.NK_HOME), '.master-key');
  const dir = process.platform === 'win32'
    ? path.join(process.env.APPDATA || process.env.USERPROFILE || '.', 'Kilohub')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'Kilohub')
      : path.join(os.homedir(), '.config', 'Kilohub');
  return path.join(dir, '.master-key');
}

function getMasterKey() {
  if (masterKey) return masterKey;
  const keyFile = masterKeyPath();
  try {
    if (fs.existsSync(keyFile)) {
      masterKey = fs.readFileSync(keyFile);
    } else {
      ensureDir(path.dirname(keyFile));
      masterKey = crypto.randomBytes(32);
      fs.writeFileSync(keyFile, masterKey, { mode: 0o600 });
      if (process.platform === 'win32') {
        try {
          require('child_process').execFileSync('icacls',
            [keyFile, '/inheritance:r', '/grant:r', (process.env.USERNAME || 'Users') + ':(F)'],
            { windowsHide: true, stdio: 'ignore' });
        } catch { /* best effort */ }
      }
    }
  } catch (e) {
    // Fail loudly: silently generating a new key would make all existing
    // encrypted provider keys unreadable on the next start.
    throw new Error('Не удалось получить мастер-ключ (' + keyFile + '): ' + e.message);
  }
  return masterKey;
}

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getMasterKey(), iv);
  const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

function decrypt(value) {
  try {
    const raw = Buffer.from(value, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getMasterKey(), raw.slice(0, 12));
    decipher.setAuthTag(raw.slice(12, 28));
    return Buffer.concat([decipher.update(raw.slice(28)), decipher.final()]).toString('utf8');
  } catch (e) {
    log.warn('Не удалось расшифровать ключ провайдера: ' + e.message);
    return null;
  }
}

function loadProviders() {
  ensureDirs();
  return readJson(PROVIDERS_FILE, { providers: {}, bindings: {} });
}

function saveProviders(data) {
  // Never persist plaintext keys in metadata.
  const safeBindings = {};
  for (const [aid, list] of Object.entries(data.bindings || {})) {
    safeBindings[aid] = (list || []).map(b => {
      const { key: _key, apiKey: _apiKey, ...rest } = b;
      return rest;
    });
  }
  writeJson(PROVIDERS_FILE, { providers: data.providers || {}, bindings: safeBindings });
}

const PROVIDER_TYPES = ['openrouter', 'openai', 'anthropic', 'custom'];

function validateProvider(p) {
  if (!p || typeof p !== 'object') return 'Некорректный объект провайдера';
  if (!p.id || typeof p.id !== 'string') return 'Не указан id';
  if (!PROVIDER_TYPES.includes(p.type)) return 'Неизвестный тип: ' + p.type;
  if (!p.name || typeof p.name !== 'string') return 'Не указано имя';
  if (!p.defaultModel || typeof p.defaultModel !== 'string') return 'Не указана модель по умолчанию';
  if (p.type === 'custom' && !p.baseUrl) return 'Для custom нужен baseUrl';
  return null;
}

const PROVIDER_FIELDS = ['id', 'type', 'name', 'defaultModel', 'baseUrl'];
function pickProviderFields(p) {
  const out = {};
  for (const f of PROVIDER_FIELDS) if (p[f] !== undefined) out[f] = p[f];
  return out;
}

function addProvider(p) {
  assertEnabled();
  const err = validateProvider(p);
  if (err) throw new Error(err);
  const data = loadProviders();
  if (data.providers[p.id]) throw new Error('Провайдер уже существует: ' + p.id);
  data.providers[p.id] = { ...pickProviderFields(p), createdAt: Date.now(), updatedAt: Date.now() };
  saveProviders(data);
  log.info('Добавлен провайдер: ' + p.id);
  return p.id;
}

function updateProvider(id, patch) {
  assertEnabled();
  const data = loadProviders();
  if (!data.providers[id]) throw new Error('Провайдер не найден: ' + id);
  const safePatch = { ...pickProviderFields(patch) };
  delete safePatch.id; // id is immutable — bindings reference it
  const updated = { ...data.providers[id], ...safePatch, updatedAt: Date.now() };
  const err = validateProvider(updated);
  if (err) throw new Error(err);
  data.providers[id] = updated;
  saveProviders(data);
  return updated;
}

function deleteProvider(id) {
  assertEnabled();
  const data = loadProviders();
  if (!data.providers[id]) return false;
  for (const aid of Object.keys(data.bindings || {})) {
    const removed = (data.bindings[aid] || []).filter(b => b.providerId === id);
    for (const b of removed) deleteKey(aid, b.id);
    data.bindings[aid] = data.bindings[aid].filter(b => b.providerId !== id);
  }
  delete data.providers[id];
  saveProviders(data);
  return true;
}

function publicProvider(p) {
  if (!p) return null;
  const out = {};
  for (const f of PROVIDER_FIELDS) if (p[f] !== undefined) out[f] = p[f];
  out.createdAt = p.createdAt || null;
  out.updatedAt = p.updatedAt || null;
  return out;
}
function getProvider(id) { return publicProvider(loadProviders().providers[id]); }
function listProviders() { return Object.values(loadProviders().providers).map(publicProvider); }

function getBindings(accountId) {
  return (loadProviders().bindings[accountId] || []).map(b => {
    const set = hasKeyFile(accountId, b.id);
    return { ...b, key: set ? '••••••••' : null, keySet: set };
  });
}

function addBinding(accountId, binding) {
  assertEnabled();
  const data = loadProviders();
  if (!data.providers[binding.providerId]) throw new Error('Провайдер не найден: ' + binding.providerId);
  if (!data.bindings[accountId]) data.bindings[accountId] = [];
  const existing = data.bindings[accountId].find(b => b.providerId === binding.providerId && b.model === binding.model);
  if (existing) throw new Error('Такая привязка уже существует для этого провайдера/модели');
  const id = 'b-' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  const entry = {
    id,
    providerId: binding.providerId,
    model: binding.model,
    priority: Number(binding.priority) || 0,
    enabled: binding.enabled !== false,
    createdAt: Date.now()
  };
  data.bindings[accountId].push(entry);
  saveProviders(data);
  if (binding.key) saveKey(accountId, id, binding.key);
  return id;
}

function updateBinding(accountId, bindingId, patch) {
  assertEnabled();
  const data = loadProviders();
  const list = data.bindings[accountId] || [];
  const idx = list.findIndex(b => b.id === bindingId);
  if (idx === -1) throw new Error('Привязка не найдена');
  const { key, apiKey: _apiKey, ...safePatch } = patch;
  list[idx] = { ...list[idx], ...safePatch };
  saveProviders(data);
  if (key) saveKey(accountId, bindingId, key);
  const has = hasKeyFile(accountId, bindingId);
  return { ...list[idx], key: has ? '••••••••' : null, keySet: has };
}

function deleteBinding(accountId, bindingId) {
  assertEnabled();
  const data = loadProviders();
  const list = data.bindings[accountId] || [];
  const idx = list.findIndex(b => b.id === bindingId);
  if (idx === -1) return false;
  deleteKey(accountId, bindingId);
  list.splice(idx, 1);
  saveProviders(data);
  return true;
}

function keyFile(accountId, bindingId) {
  return path.join(KEYS_DIR, accountId + '_' + bindingId + '.key');
}
function hasKeyFile(accountId, bindingId) { return fs.existsSync(keyFile(accountId, bindingId)); }
function saveKey(accountId, bindingId, plaintext) {
  assertEnabled();
  ensureDir(KEYS_DIR);
  fs.writeFileSync(keyFile(accountId, bindingId), encrypt(plaintext), { mode: 0o600 });
}
function loadKey(accountId, bindingId) {
  try { return decrypt(fs.readFileSync(keyFile(accountId, bindingId), 'utf8')); }
  catch { return null; }
}
function deleteKey(accountId, bindingId) {
  try { fs.rmSync(keyFile(accountId, bindingId), { force: true }); } catch {}
}

function resolveProviderForAccount(accountId, preferredType) {
  const data = loadProviders();
  const all = (data.bindings[accountId] || [])
    .filter(b => b.enabled && data.providers[b.providerId])
    .sort((a, b) => (b.priority || 0) - (a.priority || 0));
  // A binding marked as failed is skipped; if every one failed, retry them all.
  const healthy = all.filter(b => !b.failedUntil || b.failedUntil <= Date.now());
  const list = healthy.length ? healthy : all;
  if (!list.length) return null;
  if (preferredType) {
    const found = list.find(b => data.providers[b.providerId].type === preferredType);
    if (found) return found;
  }
  return list[0];
}

function buildConfig(binding, accountId, data) {
  const provider = (data || loadProviders()).providers[binding.providerId];
  if (!provider) return null;
  const key = loadKey(accountId, binding.id);
  const model = binding.model || provider.defaultModel;
  return {
    provider: { ...provider },
    binding: { ...binding, key: key ? '••••••••' : null, keySet: !!key },
    apiKey: key,
    model,
    baseUrl: provider.baseUrl,
    openaiCompatible: { apiKey: key, baseURL: provider.baseUrl, model }
  };
}

function getProviderConfigForAccount(accountId, preferredType) {
  const binding = resolveProviderForAccount(accountId, preferredType);
  if (!binding) return null;
  return buildConfig(binding, accountId, loadProviders());
}

// Mark a binding as temporarily failed so the next config sync uses the next
// provider by priority. `until` is a timestamp in milliseconds.
function markBindingFailed(accountId, bindingId, untilMs) {
  const data = loadProviders();
  const b = (data.bindings[accountId] || []).find(x => x.id === bindingId);
  if (!b) return false;
  b.failedUntil = Date.now() + (Number(untilMs) || 60000);
  saveProviders(data);
  return true;
}

function clearBindingFailure(accountId, bindingId) {
  const data = loadProviders();
  const b = (data.bindings[accountId] || []).find(x => x.id === bindingId);
  if (!b) return false;
  delete b.failedUntil;
  saveProviders(data);
  return true;
}

// Providers ordered by priority — used for fallback when the primary fails.
function getAllProviderConfigsForAccount(accountId) {
  const data = loadProviders();
  return (data.bindings[accountId] || [])
    .filter(b => b.enabled && data.providers[b.providerId])
    .filter(b => !b.failedUntil || b.failedUntil <= Date.now())
    .sort((a, b) => (b.priority || 0) - (a.priority || 0))
    .map(b => buildConfig(b, accountId, data))
    .filter(Boolean);
}

const VERIFY_URLS = {
  openrouter: 'https://openrouter.ai/api/v1/key',
  openai: 'https://api.openai.com/v1/models',
  anthropic: 'https://api.anthropic.com/v1/models'
};

async function verifyKey(accountId, bindingId) {
  const data = loadProviders();
  const binding = (data.bindings[accountId] || []).find(b => b.id === bindingId);
  if (!binding) return { ok: false, error: 'Привязка не найдена' };
  const key = loadKey(accountId, bindingId);
  if (!key) return { ok: false, error: 'Ключ не задан' };
  const provider = data.providers[binding.providerId];
  if (!provider) return { ok: false, error: 'Провайдер не найден' };
  const url = provider.type === 'custom'
    ? String(provider.baseUrl || '').replace(/\/$/, '') + '/models'
    : VERIFY_URLS[provider.type];
  if (!url) return { ok: false, error: 'Неизвестный тип провайдера' };
  const headers = { Authorization: 'Bearer ' + key };
  if (provider.type === 'anthropic') headers['x-api-key'] = key;
  if (provider.type === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: 'Неверный ключ (HTTP ' + res.status + ')' };
    }
    if (!res.ok) return { ok: false, error: 'Не удалось проверить ключ (HTTP ' + res.status + ')' };
    return { ok: true, message: 'Ключ рабочий' };
  } catch (e) {
    return { ok: false, error: 'Не удалось проверить ключ: ' + e.message };
  }
}

// Idempotent migration from an old kilo-hub config. Creates a backup first.
function migrateFromKiloHub() {
  assertEnabled();
  const source = process.env.KILO_HUB_HOME
    ? path.join(path.resolve(process.env.KILO_HUB_HOME), '.env')
    : path.join(os.homedir(), 'Documents', 'GitHub', 'kilo-hub', '.env');
  if (!fs.existsSync(source)) return { ok: false, error: 'Файл kilo-hub/.env не найден', migrated: 0 };
  const text = fs.readFileSync(source, 'utf8');
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i === -1) continue;
    env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
  }
  const data = loadProviders();
  const file = path.join(DIRS.data, 'providers.json');
  if (fs.existsSync(file)) {
    const backup = file + '.bak-' + Date.now();
    try { fs.copyFileSync(file, backup); } catch {}
  }
  let migrated = 0;
  if (!data.providers['kilo-hub']) {
    data.providers['kilo-hub'] = {
      id: 'kilo-hub', type: 'openrouter', name: 'Kilo Hub (OpenRouter)',
      defaultModel: 'kilo/particle-ai/particle-1:free',
      createdAt: Date.now(), updatedAt: Date.now()
    };
    migrated++;
  }
  // Persist the provider before creating bindings (they re-read from disk).
  saveProviders(data);
  for (const acc of AGENT_IDS) {
    const key = env[acc];
    if (!key) continue;
    if (!data.bindings[acc]) data.bindings[acc] = [];
    const exists = data.bindings[acc].find(b => b.providerId === 'kilo-hub' && b.model === 'kilo-hub:default');
    if (exists) {
      saveKey(acc, exists.id, key); // idempotent: refresh key, no duplicate
      continue;
    }
    const id = 'b-' + Date.now().toString(36) + Math.random().toString(36).slice(2);
    data.bindings[acc].push({
      id, providerId: 'kilo-hub', model: 'kilo-hub:default', priority: 0, enabled: true, createdAt: Date.now()
    });
    saveKey(acc, id, key);
    migrated++;
  }
  saveProviders(data);
  return { ok: true, migrated };
}

module.exports = {
  PROVIDER_TYPES,
  enabled,
  loadProviders,
  addProvider,
  updateProvider,
  deleteProvider,
  getProvider,
  listProviders,
  getBindings,
  addBinding,
  updateBinding,
  deleteBinding,
  loadKey,
  saveKey,
  getProviderConfigForAccount,
  getAllProviderConfigsForAccount,
  resolveProviderForAccount,
  markBindingFailed,
  clearBindingFailure,
  verifyKey,
  migrateFromKiloHub,
  masterKeyPath
};
