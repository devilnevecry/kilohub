'use strict';
/*
 * Profile removal with renumbering.
 *
 * Accounts are addressed positionally (account1..accountN), each with its own
 * profile dir (tokens live in profiles/<id>/data/kilo/auth.json and are owned
 * by Kilo CLI). Deleting accountK therefore:
 *   1. deletes profiles/accountK entirely (token included — this is the point);
 *   2. shifts every higher profile down by one (accountK+1 -> accountK, ...),
 *      moving profiles/, projects/, data/usage, data/active and data/runs dirs;
 *   3. remaps the in-memory/persisted state (agents, task account refs);
 *   4. remaps account-keyed JSON caches (auth status/probes, telegram tokens);
 *   5. updates data/accounts.json via paths.setAccountCount (AGENT_IDS is
 *      mutated in place, so the running server sees the new count).
 *
 * Callers must refuse deletion while affected agents have queued/running
 * tasks — shifting a profile out from under a running Kilo process would
 * corrupt its session. kilo.db absolute paths inside shifted profiles are
 * repaired by kilo-db.repairProfiles at the next bootstrap (and by the
 * repair endpoint immediately).
 */
const fs = require('fs');
const path = require('path');
const {
  DIRS, AGENT_IDS, accountNumber, profileDir,
  setAccountCount, ensureProfile, writeGitConfig
} = require('./paths');
const { readJson, writeJson, ensureDir } = require('./util');

function isAccountId(id) { return /^account[1-9]$/.test(String(id || '')); }

function assertInsideProfile(id) {
  const dir = path.resolve(profileDir(id));
  const root = path.resolve(DIRS.profiles);
  if (!isAccountId(id) || !dir.startsWith(root + path.sep) || path.basename(dir) !== id) {
    throw new Error('Invalid profile: ' + id);
  }
  return dir;
}

function movePath(src, dst) {
  try {
    if (!fs.existsSync(src)) return false;
    ensureDir(path.dirname(dst));
    fs.renameSync(src, dst);
    return true;
  } catch { return false; }
}

function shiftDir(baseDir, delNum, count) {
  for (let i = delNum + 1; i <= count; i++) {
    movePath(path.join(baseDir, 'account' + i), path.join(baseDir, 'account' + (i - 1)));
  }
}

function shiftFile(baseDir, suffix, delNum, count) {
  for (let i = delNum + 1; i <= count; i++) {
    movePath(path.join(baseDir, 'account' + i + suffix), path.join(baseDir, 'account' + (i - 1) + suffix));
  }
}

// Remap {accountN: value} maps: drop the deleted key, shift higher keys down.
// Values that mention their own account id in an `agent`/`account` field are
// rewritten to the new id.
function remapKeyedObject(obj, delNum) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    const n = accountNumber(key);
    if (!n) { out[key] = value; continue; }
    if (n === delNum) continue;
    const newKey = n > delNum ? 'account' + (n - 1) : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const v = { ...value };
      if (v.agent === key) v.agent = newKey;
      if (v.account === key) v.account = newKey;
      out[newKey] = v;
    } else {
      out[newKey] = value;
    }
  }
  return out;
}

function remapJsonFile(file, delNum, pick) {
  try {
    if (!fs.existsSync(file)) return;
    const raw = readJson(file, null);
    if (!raw || typeof raw !== 'object') return;
    if (pick) {
      const sub = pick(raw);
      if (!sub || typeof sub !== 'object') return;
      pick(raw, remapKeyedObject(sub, delNum));
    } else {
      const remapped = remapKeyedObject(raw, delNum);
      for (const k of Object.keys(raw)) delete raw[k];
      Object.assign(raw, remapped);
    }
    writeJson(file, raw);
  } catch { /* caches are disposable */ }
}

function fixProjectPath(project, oldId, newId) {
  if (!project) return project;
  const marker = path.join(DIRS.projects, oldId);
  const relative = path.relative(marker, path.resolve(project));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return project;
  return path.join(DIRS.projects, newId, relative);
}

// Remap a live state object (or the parsed state.json) after deletion.
function remapStateObject(st, delNum, count) {
  if (!st || !st.agents) return;
  const agents = {};
  for (let i = 1; i <= count; i++) {
    const id = 'account' + i;
    if (i < delNum) {
      if (st.agents[id]) agents[id] = st.agents[id];
    } else if (i > delNum) {
      const a = st.agents[id];
      if (!a) continue;
      const newId = 'account' + (i - 1);
      a.id = newId;
      a.project = fixProjectPath(a.project, id, newId) || path.join(DIRS.projects, newId);
      agents[newId] = a;
    }
  }
  st.agents = agents;
  for (const t of (st.tasks || [])) {
    const n = accountNumber(t && t.account);
    if (n === delNum) { t.formerAccount=t.account; t.accountRemoved=true; }
    if (n && n > delNum) { t.project=fixProjectPath(t.project,t.account,'account'+(n-1)); t.account='account'+(n-1); }
  }
}

function removeProfile(id, opts) {
  const options = opts || {};
  const delNum = accountNumber(id);
  if (!delNum || !AGENT_IDS.includes(id)) throw new Error('Unknown account: ' + id);
  const count = AGENT_IDS.length;
  if (count <= 1) throw new Error('Cannot delete the last profile');

  const dir = assertInsideProfile(id);
  // A non-empty project folder blocks renumbering on Windows and POSIX.
  // Stage both trees before discarding credentials. Undo renames on failure.
  const stamp = require('crypto').randomUUID();
  const tomb = path.join(DIRS.profiles, '.removed-' + stamp);
  const archive = path.join(DIRS.projects, 'saved-' + id + '-' + stamp);
  const moved = [];
  function rename(src, dst) {
    if (!fs.lstatSync(src, { throwIfNoEntry: false })) return;
    fs.renameSync(src, dst);
    moved.push([src, dst]);
  }
  try {
    rename(path.join(DIRS.projects, id), archive);
    rename(dir, tomb);
    for (let n = delNum + 1; n <= count; n++) {
      for (const root of [DIRS.profiles, DIRS.projects]) {
        rename(path.join(root, 'account' + n), path.join(root, 'account' + (n - 1)));
      }
    }
  } catch (err) {
    for (const [src, dst] of moved.reverse()) fs.renameSync(dst, src);
    throw err;
  }
  fs.rmSync(tomb, { recursive: true, force: true });
  shiftFile(DIRS.usage, '.json', delNum, count);
  shiftFile(DIRS.active, '.json', delNum, count);
  shiftDir(path.join(DIRS.data, 'runs'), delNum, count);

  const shifted = [];
  for (let i = delNum; i < count; i++) {
    const newId = 'account' + i;
    shifted.push(newId);
    ensureProfile(newId);
    try { writeGitConfig(newId); } catch { /* best effort */ }
  }

  if (options.state) {
    remapStateObject(options.state, delNum, count);
  } else {
    const stateFile = path.join(DIRS.data, 'state.json');
    try {
      const st = readJson(stateFile, null);
      if (st) { remapStateObject(st, delNum, count); writeJson(stateFile, st); }
    } catch { /* state will be rebuilt on next start */ }
  }

  remapJsonFile(path.join(DIRS.data, 'auth-status.json'), delNum);
  remapJsonFile(path.join(DIRS.data, 'auth-probes.json'), delNum);
  remapJsonFile(path.join(DIRS.data, 'telegram.json'), delNum, (raw, next) => {
    if (next) raw.botTokens = next; else return raw.botTokens;
  });
  setAccountCount(count - 1);
  return { removed: id, count: count - 1, shifted, archive: fs.existsSync(archive) ? archive : null };
}

module.exports = { removeProfile, remapStateObject, isAccountId, assertInsideProfile };
