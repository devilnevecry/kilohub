'use strict';
/*
 * Kilo CLI stores the project path in profiles/<account>/data/kilo/kilo.db.
 * When a profile folder is copied between operating systems (Windows -> macOS
 * or back), that path still points to the old machine (e.g. C:/Users/...).
 * Kilo then fails during instance bootstrap with:
 *   "Unexpected server error. Check server logs for details."
 * or "Failed query: select ... from project ...".
 *
 * This module remaps stale project worktrees/sandboxes to the current code
 * root, but only when the mapped path really exists. Nothing is deleted:
 * entries that cannot be mapped are dropped from the sandboxes list because
 * Kilo regenerates it.
 */
const fs = require('fs');
const path = require('path');
const { CODE_ROOT, profilePaths } = require('./paths');

let sqliteModule;
function loadSqlite() {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    sqliteModule = require('node:sqlite');
  } catch {
    sqliteModule = false;
  }
  return sqliteModule;
}

function isForeignAbsolute(p) {
  const s = String(p == null ? '' : p);
  if (process.platform === 'win32') return s.startsWith('/');
  return /^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s);
}

function exists(p) {
  if (isForeignAbsolute(p)) return false;
  try { return !!p && fs.existsSync(p); } catch { return false; }
}

function toPosix(p) { return String(p == null ? '' : p).replace(/\\/g, '/'); }

function segmentsOf(p) {
  return toPosix(p).split('/').filter(s => s && s !== '.' && s !== '..');
}

function sameBase(a, b) {
  const sa = segmentsOf(a);
  const sb = segmentsOf(b);
  if (!sa.length || !sb.length) return false;
  return sa[sa.length - 1].toLowerCase() === sb[sb.length - 1].toLowerCase();
}

// Find an existing suffix of `p` under `root`:
//   C:/Users/x/GitHub/NEWkilo/worktrees/account1/t-1 -> <root>/worktrees/account1/t-1
function mapStale(p, root) {
  const segs = segmentsOf(p);
  for (let i = 1; i < segs.length; i++) {
    const candidate = path.join(root, ...segs.slice(i));
    if (exists(candidate)) return candidate;
  }
  // A project row for the panel root has no relative suffix. Match by folder
  // name so an old absolute path like C:/.../NEWkilo maps to the current root.
  if (sameBase(p, root)) return root;
  return null;
}

function parseSandboxes(value) {
  try {
    const arr = JSON.parse(value == null ? '[]' : value);
    return Array.isArray(arr) ? arr.filter(x => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function repairKiloDb(agent, opts) {
  const options = opts || {};
  const dbPath = options.dbPath || profilePaths(agent).db;
  const root = path.resolve(options.root || CODE_ROOT);
  if (!exists(dbPath)) return { ok: true, changed: false, reason: 'no-db' };
  const sqlite = loadSqlite();
  if (!sqlite) return { ok: false, changed: false, reason: 'no-node-sqlite' };

  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath);
  } catch (e) {
    return { ok: false, changed: false, error: e.message };
  }

  let changed = 0;
  try {
    db.exec('PRAGMA busy_timeout=' + (Number(options.busyTimeout) || 3000));
    const projects = db.prepare('SELECT id, worktree, sandboxes FROM project').all();
    const setWorktree = db.prepare('UPDATE project SET worktree = ?, time_updated = ? WHERE id = ?');
    const setSandboxes = db.prepare('UPDATE project SET sandboxes = ? WHERE id = ?');
    const hasDirTable = !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_directory'"
    ).get();

    for (const row of projects) {
      const worktree = row.worktree == null ? '' : String(row.worktree);
      const staleWorktree = worktree && worktree !== '/' && !exists(worktree);
      const mappedWorktree = staleWorktree ? mapStale(worktree, root) : null;
      if (mappedWorktree && mappedWorktree !== worktree) {
        setWorktree.run(mappedWorktree, Date.now(), row.id);
        changed++;
      }

      const sandboxes = parseSandboxes(row.sandboxes);
      const next = [];
      for (const item of sandboxes) {
        const mapped = exists(item) ? item : mapStale(item, root);
        if (mapped && !next.includes(mapped)) next.push(mapped);
      }
      if (next.length !== sandboxes.length || next.some((v, i) => v !== sandboxes[i])) {
        setSandboxes.run(JSON.stringify(next), row.id);
        changed++;
      }

      if (hasDirTable && (mappedWorktree || staleWorktree)) {
        const dirs = db.prepare('SELECT directory, type, strategy, time_created FROM project_directory WHERE project_id = ?').all(row.id);
        const remove = db.prepare('DELETE FROM project_directory WHERE project_id = ? AND directory = ?');
        const insert = db.prepare(
          'INSERT OR IGNORE INTO project_directory (project_id, directory, type, strategy, time_created) VALUES (?, ?, ?, ?, ?)'
        );
        for (const d of dirs) {
          const dir = d.directory == null ? '' : String(d.directory);
          if (!dir || exists(dir)) continue;
          const mapped = mapStale(dir, root);
          if (!mapped) continue;
          remove.run(row.id, dir);
          insert.run(row.id, mapped, d.type, d.strategy, d.time_created);
          changed++;
        }
      }
    }
  } catch (e) {
    return { ok: false, changed, error: e.message };
  } finally {
    try { db.close(); } catch {}
  }

  return { ok: true, changed, db: dbPath };
}

function repairProfiles(agents, opts) {
  const out = {};
  for (const agent of agents) out[agent] = repairKiloDb(agent, opts);
  return out;
}

function looksLikeRoot(p, root) {
  const base = path.basename(root).toLowerCase();
  if (!base) return false;
  return segmentsOf(p).some(s => s.toLowerCase() === base);
}

// data/state.json also stores absolute paths (agent project, task project,
// worktreeDir, logFile). After moving profiles between machines they point at
// the old OS. Remap only paths that are gone and whose target exists here.
function repairStatePaths(state, opts) {
  const root = path.resolve((opts && opts.root) || CODE_ROOT);
  const settings = (opts && opts.agents) || null;
  let changed = 0;
  const fix = (obj, key, fallback) => {
    if (!obj || typeof obj[key] !== 'string' || !obj[key]) return;
    const value = obj[key];
    if (exists(value)) return;
    const mapped = mapStale(value, root);
    if (mapped && mapped !== value) { obj[key] = mapped; changed++; return; }
    if (fallback && looksLikeRoot(value, root)) { obj[key] = fallback; changed++; }
  };
  for (const [aid, agent] of Object.entries((state && state.agents) || {})) {
    if (settings && !settings.includes(aid)) continue;
    fix(agent, 'project', path.join(root, 'projects', aid));
  }
  for (const task of ((state && state.tasks) || [])) {
    fix(task, 'project');
    fix(task, 'worktreeDir');
    fix(task, 'logFile');
  }
  return changed;
}

module.exports = { repairKiloDb, repairProfiles, repairStatePaths, mapStale };
