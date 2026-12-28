'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { DIRS, profilePaths, AGENT_IDS } = require('./paths');
const { ensureDir, readJson, writeJson, clamp } = require('./util');
const S = require('./state');
const log = require('./log');

const live = new Map(); // agent -> { windowStart, ids: {id: ts} }
const dbCache = new Map(); // agent -> { at, ids:Set, error }
let pollTimer = null;

function windowStart(resetHour, nowMs) {
  const now = nowMs || Date.now();
  const h = clamp(Number(resetHour) || 0, 0, 23);
  const d = new Date(now);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, 0, 0, 0);
  if (start.getTime() > now) start.setDate(start.getDate() - 1);
  return start.getTime();
}

function nextReset(resetHour, nowMs) {
  const start = windowStart(resetHour, nowMs);
  const d = new Date(start);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

function ledgerFile(aid) { return path.join(DIRS.usage, aid + '.json'); }

function loadLive(aid, start) {
  let v = live.get(aid);
  if (!v) {
    const raw = readJson(ledgerFile(aid), null);
    v = raw && raw.windowStart === start && raw.ids ? raw : { windowStart: start, ids: {} };
    live.set(aid, v);
  }
  if (v.windowStart !== start) { v.windowStart = start; v.ids = {}; }
  return v;
}

function saveLive(aid) {
  const v = live.get(aid);
  if (!v) return;
  ensureDir(DIRS.usage);
  try { writeJson(ledgerFile(aid), v); } catch (e) { log.warn('quota ledger save failed', e.message); }
}

function readDbIds(aid, start, force) {
  const cached = dbCache.get(aid);
  if (!force && cached && Date.now() - cached.at < 2500) return cached;
  const p = profilePaths(aid).db;
  const out = { at: Date.now(), ids: new Set(), error: null };
  if (!fs.existsSync(p)) { dbCache.set(aid, out); return out; }
  let db;
  try {
    db = new DatabaseSync(p, { readOnly: true });
    db.exec('PRAGMA busy_timeout=2000');
    const rows = db.prepare(
      "SELECT id FROM message WHERE json_extract(data,'$.role')='assistant' " +
      "AND time_created >= ? AND COALESCE(json_extract(data,'$.tokens.total'),0) > 0"
    ).all(start);
    for (const r of rows) out.ids.add(r.id);
  } catch (e) {
    out.error = e.message;
  } finally {
    try { if (db) db.close(); } catch {}
  }
  dbCache.set(aid, out);
  return out;
}

function usedOf(aid, force) {
  const a = S.agent(aid);
  const start = windowStart(a.quota.resetHour);
  const lv = loadLive(aid, start);
  const db = readDbIds(aid, start, force);
  const ids = new Set(db.ids);
  for (const mid of Object.keys(lv.ids)) ids.add(mid);
  const measured = ids.size;
  const used = Math.max(0, measured + (Number(a.quota.offset) || 0));
  return { used, measured, dbCount: db.ids.size, liveCount: Object.keys(lv.ids).length, start, dbError: db.error };
}

function status(aid, force) {
  const a = S.agent(aid);
  const now = Date.now();
  const u = usedOf(aid, force);
  const limit = Math.max(1, Number(a.quota.limit) || 200);
  const remaining = Math.max(0, limit - u.used);
  const pct = clamp((u.used / limit) * 100, 0, 100);
  const resetAt = nextReset(a.quota.resetHour, now);
  const limitedUntil = Number(a.quota.limitedUntil) || 0;
  const limited = limitedUntil > now || u.used >= limit;
  return {
    used: u.used, measured: u.measured, dbCount: u.dbCount, liveCount: u.liveCount,
    limit, remaining, pct, resetAt, windowStart: u.start, limited,
    limitedUntil: limited ? Math.max(limitedUntil, u.used >= limit ? resetAt : 0) : 0,
    dbError: u.dbError, offset: Number(a.quota.offset) || 0,
    calibration: a.quota.calibration || null,
    resetHour: a.quota.resetHour
  };
}

function notifyWarnings(aid, st) {
  const a = S.agent(aid);
  const ws = st.windowStart;
  const w = a.quota.warnings || {};
  const crossed = [];
  if (st.pct >= 80 && w['80'] !== ws) { w['80'] = ws; crossed.push(80); }
  if (st.pct >= 95 && w['95'] !== ws) { w['95'] = ws; crossed.push(95); }
  if (st.used >= st.limit && w['100'] !== ws) {
    w['100'] = ws;
    crossed.push(100);
    a.quota.limitedUntil = Math.max(Number(a.quota.limitedUntil) || 0, st.resetAt);
  }
  if (crossed.length) {
    a.quota.warnings = w;
    S.save();
    for (const lvl of crossed) {
      const msg = lvl === 100
        ? `${aid}: quota exhausted (${st.used}/${st.limit})`
        : `${aid}: used ${lvl}% quota (${st.used}/${st.limit})`;
      log.warn(msg);
      S.emit('quota-warning', { agent: aid, level: lvl, ...st });
    }
  }
}

async function refresh(aid, force) {
  const a = S.agent(aid);
  const st = status(aid, force);
  // Skip writes and SSE broadcasts when the sampled quota has not changed.
  const live = a.quota.live;
  if (!force && live && a.quota.lastWindowStart === st.windowStart &&
      Object.keys(live).every(key => live[key] === st[key])) return st;
  // new window: clear limit and warnings
  const prevStart = a.quota.lastWindowStart;
  if (prevStart && prevStart !== st.windowStart) {
    a.quota.limitedUntil = null;
    a.quota.warnings = {};
  }
  a.quota.lastWindowStart = st.windowStart;
  a.quota.lastUsed = st.used;
  a.quota.lastCountAt = Date.now();
  a.quota.live = { used: st.used, limit: st.limit, remaining: st.remaining, pct: st.pct, resetAt: st.resetAt, limited: st.limited, measured: st.measured };
  notifyWarnings(aid, st);
  if (st.used < st.limit && a.quota.limitedUntil && a.quota.limitedUntil <= Date.now()) a.quota.limitedUntil = null;
  if (st.used >= st.limit) a.quota.limitedUntil = Math.max(Number(a.quota.limitedUntil) || 0, st.resetAt);
  S.save();
  S.emit('quota', { agent: aid, ...st });
  return st;
}

async function refreshAll(force) {
  for (const a of AGENT_IDS) {
    try { await refresh(a, force); } catch (e) { log.warn('quota refresh ' + a, e.message); }
  }
}

function recordStep(aid, messageID, tokens) {
  const a = S.agent(aid);
  const total = Number(tokens && (tokens.total || (Number(tokens.input || 0) + Number(tokens.output || 0) + Number(tokens.reasoning || 0)))) || 0;
  if (!messageID || total <= 0) return;
  const start = windowStart(a.quota.resetHour);
  const lv = loadLive(aid, start);
  if (!lv.ids[messageID]) {
    lv.ids[messageID] = Date.now();
    saveLive(aid);
    dbCache.delete(aid);
    refresh(aid, true).catch(() => {});
  }
}

function markLimit(aid, retryAfterSec, reason) {
  const a = S.agent(aid);
  const st = status(aid);
  const until = Math.max(Date.now() + (Number(retryAfterSec) || 0) * 1000, st.used >= st.limit ? st.resetAt : 0);
  a.quota.limitedUntil = Math.max(Number(a.quota.limitedUntil) || 0, until);
  S.save();
  log.warn(`${aid}: rate limited (${reason || '429'}), until ${new Date(a.quota.limitedUntil).toLocaleString('ru-RU')}`);
  S.emit('quota-limit', { agent: aid, until: a.quota.limitedUntil, reason: reason || '429' });
  try {
    require('./telegram').notify('quota_exhausted', {
      account: aid, limit: st.limit, resetAt: a.quota.limitedUntil, reason: reason || '429'
    });
  } catch {}
  return refresh(aid, true);
}

function setLimit(aid, n) {
  const a = S.agent(aid);
  a.quota.limit = Math.max(1, Number(n) || 200);
  S.save();
  return refresh(aid, true);
}

function setResetHour(aid, h) {
  const a = S.agent(aid);
  a.quota.resetHour = clamp(Number(h) || 0, 0, 23);
  a.quota.warnings = {};
  a.quota.limitedUntil = null;
  dbCache.delete(aid);
  S.save();
  return refresh(aid, true);
}

function setOffset(aid, offset) {
  const a = S.agent(aid);
  a.quota.offset = Number(offset) || 0;
  a.quota.warnings = {};
  S.save();
  return refresh(aid, true);
}

function adjust(aid, delta) {
  const a = S.agent(aid);
  a.quota.offset = (Number(a.quota.offset) || 0) + (Number(delta) || 0);
  a.quota.warnings = {};
  S.save();
  return refresh(aid, true);
}

function calibrate(aid, realRemaining) {
  const a = S.agent(aid);
  const st = status(aid, true);
  const real = clamp(Number(realRemaining), 0, st.limit);
  const targetUsed = st.limit - real;
  const measured = st.measured;
  const newOffset = targetUsed - measured;
  a.quota.offset = newOffset;
  a.quota.calibration = { at: Date.now(), realRemaining: real, measured, offset: newOffset };
  a.quota.warnings = {};
  S.save();
  log.info(`${aid}: quota calibration, actual remaining ${real}, offset ${newOffset}`);
  return refresh(aid, true);
}

function resetCounter(aid) {
  const a = S.agent(aid);
  const u = usedOf(aid, true);
  a.quota.offset = -(u.measured);
  a.quota.calibration = null;
  a.quota.warnings = {};
  a.quota.limitedUntil = null;
  S.save();
  log.info(`${aid}: quota counter reset manually`);
  return refresh(aid, true);
}

function clearLimit(aid) {
  const a = S.agent(aid);
  a.quota.limitedUntil = null;
  a.quota.warnings = {};
  S.save();
  try { require('./supervisor').rescheduleRetries(aid); } catch {}
  return refresh(aid, true);
}

function startPolling(ms) {
  if (pollTimer) return;
  const every = Math.max(2000, Number(ms) || 4000);
  pollTimer = setInterval(() => { refreshAll(false).catch(() => {}); }, every);
  if (pollTimer.unref) pollTimer.unref();
}

module.exports = {
  windowStart, nextReset, status, refresh, refreshAll, recordStep, markLimit,
  setLimit, setResetHour, setOffset, adjust, calibrate, resetCounter, clearLimit,
  startPolling
};
