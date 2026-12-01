'use strict';
/*
 * Проверка авторизации профилей.
 *
 * Важно: GET /api/v1/models на ai-gateway отвечает 200 даже с мёртвым токеном,
 * поэтому единственный достоверный признак — минимальный реальный запрос
 * инференса: POST /api/v1/chat/completions с max_tokens=1.
 * Один аккаунт = один probe-запрос; результат кэшируется и пишется в
 * data/auth-status.json (переживает перезапуск), а счётчик — в data/auth-probes.json.
 */
const fs = require('fs');
const path = require('path');
const { DIRS, profilePaths, AGENT_IDS, authToken } = require('./paths');
const { readJson, writeJson } = require('./util');
const log = require('./log');

const GATEWAY = 'https://ai-gateway.kilo.ai';
const CHAT = '/api/v1/chat/completions';
const STATUS_FILE = path.join(DIRS.data, 'auth-status.json');
const PROBES_FILE = path.join(DIRS.data, 'auth-probes.json');

const OK_TTL = 30 * 60 * 1000;      // рабочий токен проверяем не чаще раза в 30 мин
const BAD_TTL = 15 * 60 * 1000;     // «нужен вход» — тоже кэшируем
const UNKNOWN_TTL = 60 * 1000;      // сетевые/неопознанные ответы — короткий кэш

const cache = new Map();            // agent -> результат последней проверки

function fakeAuth() { return process.env.NK_FAKE_MODELS === '1' || process.env.NK_FAKE_AUTH === '1'; }

function tokenFor(aid) { return authToken(aid); }

function tokenInfo(aid) {
  const p = profilePaths(aid).auth;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    const k = j.kilo || j['kilo-gateway'] || Object.values(j)[0] || {};
    const expires = Number(k.expires) || null;
    return {
      present: !!(k.access || k.refresh),
      type: k.type || null,
      expiresAt: expires,
      expired: expires ? expires < Date.now() : null,
      mtime: (() => { try { return fs.statSync(p).mtimeMs; } catch { return null; } })()
    };
  } catch {
    return { present: false, type: null, expiresAt: null, expired: null, mtime: null };
  }
}

function readStatusFile() { return readJson(STATUS_FILE, {}) || {}; }
function writeStatus(aid, value) {
  const all = readStatusFile();
  all[aid] = value;
  try { writeJson(STATUS_FILE, all); } catch { /* best effort */ }
}

function probeModel() {
  const cached = readJson(path.join(DIRS.data, 'models.json'), null);
  const list = cached && Array.isArray(cached.models) ? cached.models : [];
  const prefer = [/particle-ai\/particle-1:free/i, /kilo-auto\/free/i, /reflection\/beam-free/i, /:free$/i];
  for (const re of prefer) {
    const m = list.find(x => x && x.free && re.test(x.id));
    if (m) return m.id;
  }
  const anyFree = list.find(x => x && x.free);
  if (anyFree) return anyFree.id;
  return 'particle-ai/particle-1:free';
}

function probeCandidates() {
  const first = probeModel();
  const base = ['particle-ai/particle-1:free', 'kilo-auto/free', 'reflection/beam-free'];
  return Array.from(new Set([first, ...base]));
}

function countProbe(aid, status, code) {
  let data = readJson(PROBES_FILE, { total: 0, byAgent: {}, at: null, last: null });
  if (!data || typeof data !== 'object') data = { total: 0, byAgent: {}, at: null, last: null };
  data.total = (Number(data.total) || 0) + 1;
  data.byAgent = data.byAgent || {};
  data.byAgent[aid] = (Number(data.byAgent[aid]) || 0) + 1;
  data.at = Date.now();
  data.last = { agent: aid, status: status || 0, code: code || null, at: Date.now() };
  try { writeJson(PROBES_FILE, data); } catch { /* best effort */ }
}

function probeMeta() {
  const d = readJson(PROBES_FILE, null);
  return d && typeof d === 'object' ? d : { total: 0, byAgent: {}, at: null, last: null };
}

async function probeInference(aid) {
  const token = tokenFor(aid);
  if (!token) return { ok: false, needLogin: true, status: 0, code: 'NO_TOKEN', error: 'Нет токена в профиле' };
  let last = { ok: false, needLogin: false, status: 0, code: null, error: 'Проверка не выполнена' };
  for (const model of probeCandidates()) {
    let res;
    try {
      res = await fetch(GATEWAY + CHAT, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          temperature: 0,
          stream: false
        }),
        signal: AbortSignal.timeout(25000)
      });
    } catch (e) {
      last = { ok: false, needLogin: false, status: 0, code: 'NETWORK', error: 'Нет связи с ai-gateway: ' + (e && e.message ? e.message : e), model };
      countProbe(aid, 0, 'NETWORK');
      return last;
    }
    let body = null;
    try { body = await res.json(); } catch { /* not json */ }
    const code = (body && ((body.error && body.error.code) || body.error_type)) || null;
    countProbe(aid, res.status, code);
    if (res.ok) return { ok: true, needLogin: false, status: res.status, code: null, error: null, model };
    if (res.status === 401 || res.status === 403 || code === 'INVALID_TOKEN' || code === 'authentication_required') {
      return { ok: false, needLogin: true, status: res.status, code: code || 'INVALID_TOKEN', error: 'Токен недействителен для инференса — нужен вход', model };
    }
    if (res.status === 429 || code === 'RATE_LIMIT' || code === 'rate_limit_exceeded') {
      return { ok: true, needLogin: false, status: res.status, code: code || 'RATE_LIMIT', error: null, note: 'Токен принят, но сейчас лимит запросов (429)', model };
    }
    // 400/404/422 чаще всего означают «нет доступа к модели» — пробуем следующую.
    last = { ok: false, needLogin: false, status: res.status, code, error: 'Gateway: HTTP ' + res.status + (code ? ' (' + code + ')' : ''), model };
    if (![400, 404, 422].includes(res.status)) return last;
  }
  return { ...last, unknown: true };
}

async function check(aid, force) {
  const info = tokenInfo(aid);
  const base = {
    agent: aid, at: Date.now(), mode: 'inference', ok: false, needLogin: false,
    status: 0, code: null, error: null, expiresAt: info.expiresAt, expired: info.expired, count: 0
  };
  if (!info.present) {
    const out = { ...base, needLogin: true, error: 'Нужен вход: в профиле нет токена' };
    cache.set(aid, out);
    return out;
  }
  if (fakeAuth()) {
    const out = { ...base, mode: 'fake', ok: true, needLogin: false, status: 200, error: null, note: 'Проверка имитируется (fake-режим)' };
    cache.set(aid, out);
    return out;
  }
  const mem = cache.get(aid);
  const disk = readStatusFile()[aid];
  const prev = mem && (!disk || (mem.at || 0) >= (disk.at || 0)) ? mem : disk;
  if (!force && prev && prev.at) {
    const ttl = prev.ok ? OK_TTL : (prev.needLogin ? BAD_TTL : UNKNOWN_TTL);
    if (Date.now() - prev.at < ttl) { cache.set(aid, prev); return prev; }
  }
  const r = await probeInference(aid);
  const out = { ...base, ...r };
  out.at = Date.now();
  cache.set(aid, out);
  writeStatus(aid, out);
  if (out.ok) log.info(`Вход ${aid}: токен рабочий${out.note ? ' — ' + out.note : ''}`);
  else if (out.needLogin) log.warn(`Вход ${aid}: требуется вход (${out.code || out.status || 'нет токена'})`);
  else log.warn(`Вход ${aid}: не удалось проверить — ${out.error || 'причина неизвестна'}`);
  return out;
}

async function checkAll(force) {
  const out = {};
  await Promise.all(AGENT_IDS.map(async a => { out[a] = await check(a, force); }));
  return out;
}

async function tokenForAny() {
  for (const a of AGENT_IDS) {
    const t = tokenFor(a);
    if (t) return { agent: a, token: t };
  }
  return null;
}

/* Совместимость со старым кодом: обычный GET к gateway. */
async function gatewayJson(aid, pathname, opts) {
  const token = tokenFor(aid);
  if (!token) throw new Error('Нет токена в профиле ' + aid);
  const res = await fetch(GATEWAY + pathname, {
    method: (opts && opts.method) || 'GET',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/json',
      ...((opts && opts.headers) || {})
    },
    body: opts && opts.body,
    signal: AbortSignal.timeout((opts && opts.timeout) || 25000)
  });
  return res;
}

module.exports = {
  GATEWAY, tokenFor, tokenInfo, gatewayJson, check, checkAll, tokenForAny,
  probeInference, probeMeta, cache, STATUS_FILE
};
