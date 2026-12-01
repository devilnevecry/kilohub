'use strict';
const fs = require('fs');
const path = require('path');
const { DIRS } = require('./paths');
const { ensureDir, redact, nowIso } = require('./util');

let current = null;
const MAX = 5 * 1024 * 1024;
const KEEP = 7;

function dayFile() {
  const d = new Date();
  return path.join(DIRS.logs, 'hub-' + d.toISOString().slice(0, 10) + '.log');
}

function rotate(file) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > MAX) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.renameSync(file, file + '.' + stamp);
      const all = fs.readdirSync(DIRS.logs).filter(f => f.startsWith(path.basename(file) + '.')).sort();
      while (all.length > KEEP) fs.unlinkSync(path.join(DIRS.logs, all.shift()));
    }
  } catch { /* best effort */ }
}

function log(level, msg, meta) {
  ensureDir(DIRS.logs);
  const file = dayFile();
  rotate(file);
  let line = nowIso() + ' ' + String(level || 'INFO').toUpperCase().padEnd(5) + ' ' + redact(msg || '');
  if (meta !== undefined) {
    try { line += ' ' + redact(typeof meta === 'string' ? meta : JSON.stringify(meta)); }
    catch { line += ' [meta]'; }
  }
  line += '\n';
  try { fs.appendFileSync(file, line, 'utf8'); } catch { /* ignore */ }
  if (process.env.NK_QUIET !== '1') {
    try { process.stdout.write(line); } catch { /* ignore */ }
  }
  current = file;
}

function info(msg, meta) { log('INFO', msg, meta); }
function warn(msg, meta) { log('WARN', msg, meta); }
function error(msg, meta) { log('ERROR', msg, meta); }
function debug(msg, meta) { if (process.env.NK_DEBUG === '1') log('DEBUG', msg, meta); }

module.exports = { log, info, warn, error, debug, get current() { return current; } };
