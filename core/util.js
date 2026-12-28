'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return fallback; }
}

function writeJson(file, value, opts) {
  ensureDir(path.dirname(file));
  const mode = opts && opts.mode !== undefined ? opts.mode : 0o600;
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  const data = opts && opts.raw !== undefined ? opts.raw : JSON.stringify(value, null, 2);
  fs.writeFileSync(tmp, data, { mode, encoding: 'utf8' });
  // Mode must be exact on the tmp file before rename (umask can narrow it),
  // so the final path never appears with wider permissions.
  try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, file);
}

function appendLine(file, line) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, line + '\n', 'utf8');
}

function id(prefix) {
  return (prefix || '') + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

function slug(s, max) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0400-\u04ff]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max || 32) || 'task';
}

function truncate(s, n) {
  s = String(s == null ? '' : s);
  return s.length <= n ? s : s.slice(0, n) + '\n… [truncated ' + (s.length - n) + ' characters.]';
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

function maskToken(s) {
  if (!s) return '';
  const str = String(s);
  if (str.length <= 8) return '***';
  return str.slice(0, 3) + '…' + str.slice(-3);
}

let secretCache = { at: 0, values: [] };

function dynamicSecrets() {
  const now = Date.now();
  if (secretCache.values.length && now - secretCache.at < 5000) return secretCache.values;
  const out = new Set();
  try {
    const paths = require('./paths');
    for (const id of paths.AGENT_IDS) {
      const t = paths.authToken(id);
      if (t && String(t).length >= 6) out.add(String(t));
    }
    try {
      const t = fs.readFileSync(path.join(paths.DIRS.data, 'hub.token'), 'utf8').trim();
      if (t.length >= 6) out.add(t);
    } catch {}
    try {
      const tg = JSON.parse(fs.readFileSync(path.join(paths.DIRS.data, 'telegram.json'), 'utf8'));
      for (const v of [tg.botToken, ...Object.values(tg.botTokens || {})]) {
        if (v && String(v).length >= 6) out.add(String(v));
      }
    } catch {}
  } catch { /* some secrets may not exist yet */ }
  secretCache = { at: now, values: [...out] };
  return secretCache.values;
}

function redact(text) {
  if (text == null) return '';
  let s = String(text);
  for (const secret of dynamicSecrets()) s = s.split(secret).join('***');
  s = s.replace(/\b\d{5,20}:[A-Za-z0-9_-]{20,}\b/g, '[bot-token]');
  s = s.replace(/\b(sk-[A-Za-z0-9_-]{8,})/g, 'sk-***');
  s = s.replace(/\b(github_pat_[A-Za-z0-9_]{8,})/g, 'github_pat_***');
  s = s.replace(/\b(ghp_[A-Za-z0-9]{8,})/g, 'ghp_***');
  s = s.replace(/\b(gho_[A-Za-z0-9]{8,})/g, 'gho_***');
  s = s.replace(/\b(xox[baprs]-[A-Za-z0-9-]{8,})/g, 'xox-***');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***');
  s = s.replace(/("(?:access|refresh|access_token|refresh_token|token|api[_-]?key|password)"\s*:\s*")[^"]{6,}(")/gi, '$1***$2');
  s = s.replace(/((?:token|api[_-]?key|password|secret)=)[^&\s"']{6,}/gi, '$1***');
  return s;
}

function nowIso() { return new Date().toISOString(); }

module.exports = { ensureDir, readJson, writeJson, appendLine, id, slug, truncate, sleep, clamp, maskToken, redact, nowIso };
