'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { DIRS, agentEnv, ensureProfile } = require('./paths');
const { ensureDir, slug } = require('./util');
const log = require('./log');

function git(args, opts) {
  const o = opts || {};
  const env = { ...agentEnv(o.account || 'account1'), ...(o.env || {}) };
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: o.cwd, env, timeout: o.timeout || 60000, windowsHide: true,
      maxBuffer: 16 * 1024 * 1024
    }, (e, stdout, stderr) => {
      resolve({
        ok: !e,
        code: e && typeof e.code === 'number' ? e.code : (e ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: e ? (String(stderr || '').trim() || e.message) : null
      });
    });
  });
}

async function isRepo(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  const r = await git(['rev-parse', '--is-inside-work-tree'], { cwd: dir });
  return r.ok && r.stdout.trim() === 'true';
}

async function repoRoot(dir) {
  const r = await git(['rev-parse', '--show-toplevel'], { cwd: dir });
  return r.ok ? r.stdout.trim() : null;
}

async function head(dir) {
  const r = await git(['rev-parse', 'HEAD'], { cwd: dir });
  return r.ok ? r.stdout.trim() : null;
}

async function status(dir) {
  const r = await git(['status','--porcelain=v1','-z'], { cwd: dir });
  const entries = r.stdout.split('\0').filter(Boolean);
  const files = [];
  for (let i=0;i<entries.length;i++) {
    const code=entries[i].slice(0,2), file=entries[i].slice(3);
    const old=/[RC]/.test(code) ? entries[++i] : undefined;
    files.push({ code,file,...(old ? { old } : {}) });
  }
  return { clean: r.ok && files.length === 0, files, error: r.error };
}

async function changedFiles(dir, base) {
  const set = new Set();
  const st = await status(dir);
  for (const f of st.files) { set.add(f.file); if (f.old) set.add(f.old); }
  if (base) {
    const d = await git(['diff', '--name-only', '-z', base], { cwd: dir });
    if (d.ok) d.stdout.split('\0').filter(Boolean).forEach(f => set.add(f));
  }
  return Array.from(set);
}

async function diffStat(dir, base) {
  const args = base ? ['diff', '--stat', base] : ['diff', '--stat'];
  const r = await git(args, { cwd: dir });
  return r.ok ? r.stdout.trim() : '';
}

async function numstat(dir, base) {
  const args = base ? ['diff', '--numstat', base] : ['diff', '--numstat'];
  const r = await git(args, { cwd: dir });
  const out = [];
  if (!r.ok) return out;
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = line.match(/^(\S+)\t(\S+)\t(.+)$/);
    if (m) out.push({ added: m[1] === '-' ? 0 : Number(m[1]), deleted: m[2] === '-' ? 0 : Number(m[2]), file: m[3] });
  }
  return out;
}

function worktreeDir(project, taskId) {
  const name = slug(path.basename(project), 40);
  return path.join(DIRS.worktrees, name, taskId);
}

async function createWorktree(task, opts) {
  const account = task.account;
  const project = opts.project || task.project;
  if (!(await isRepo(project))) {
    return { ok: false, error: 'Project is not a Git repository: ' + project, worktree: false };
  }
  const base = await head(project);
  if (!base) return { ok: false, error: 'Repository has no commits (HEAD empty)', worktree: false };
  const branch = `agent/${account}/${task.id}`;
  const dir = worktreeDir(project, task.id);
  ensureDir(path.dirname(dir));
  if (fs.existsSync(dir)) {
    // A retry may have useful uncommitted work. Verify ownership before reuse.
    const registered = await git(['worktree', 'list', '--porcelain', '-z'], { cwd: project, account });
    const expected = fs.realpathSync(dir);
    const owned = registered.ok && registered.stdout.split('\0\0').some(entry => {
      const [location, , ref] = entry.split('\0');
      const candidate = location.slice('worktree '.length);
      return ref === 'branch refs/heads/' + branch && fs.existsSync(candidate) &&
        fs.realpathSync(candidate) === expected;
    });
    if (!owned) return { ok: false, error: 'Worktree path already in use: ' + dir };
    return { ok: true, dir, branch, base: task.baseSha || base, worktree: true };
  }
  const exists = await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], { cwd: project, account });
  const args = exists.ok
    ? ['worktree', 'add', dir, branch]
    : ['worktree', 'add', '-b', branch, dir, base];
  const r = await git(args, { cwd: project, account, timeout: 120000 });
  if (!r.ok) return { ok: false, error: r.error || 'git worktree add failed', worktree: false };
  log.info(`Worktree created: ${branch} → ${dir}`);
  return { ok: true, dir, branch, base, worktree: true };
}

async function removeWorktree(task, opts) {
  const project = (opts && opts.project) || task.project;
  const dir = task.worktreeDir || (task.worktree ? worktreeDir(project, task.id) : null);
  if (!dir) return { ok: true };
  const r = await git(['worktree', 'remove', '--force', dir], { cwd: project, account: task.account, timeout: 60000 });
  return r.ok ? { ok: true, removed: dir } : { ok: false, error: r.error };
}

async function commitWorktree(task, message) {
  const dir = task.worktreeDir;
  if (!dir) return { ok: false, error: 'No worktree' };
  const staged = await git(['add', '-A'], { cwd: dir, account: task.account });
  if (!staged.ok) return { ok: false, error: staged.error };
  const r = await git(['commit', '-m', message || `agent(${task.account}): ${task.id}`], { cwd: dir, account: task.account });
  if (!r.ok && !/nothing to commit/i.test(r.stdout + r.stderr)) return { ok: false, error: r.error };
  return { ok: true };
}

const repoOps = new Set();
async function repoBusy(dir) {
  for (const marker of ['MERGE_HEAD','rebase-merge','rebase-apply','CHERRY_PICK_HEAD','REVERT_HEAD']) {
    const r = await git(['rev-parse','--git-path',marker],{cwd:dir});
    if (r.ok && fs.existsSync(path.resolve(dir,r.stdout.trim()))) return true;
  }
  return false;
}
async function guarded(task, fn) {
  const root = await repoRoot(task.project);
  if (!root) return {ok:false,error:'Project is not a Git repository'};
  let key;
  try { key=fs.realpathSync(root); } catch { key=path.resolve(root); }
  if (process.platform==='win32') key=key.toLowerCase();
  if (repoOps.has(key)) return {ok:false,error:'Another Git operation is in progress'};
  repoOps.add(key);
  try { return await fn(); } finally { repoOps.delete(key); }
}

async function mergeTask(task, opts) {
  const project = task.project;
  if (!task.branch) return { ok: false, error: 'Task has no branch' };
  const st = await status(project);
  if (st.error || await repoBusy(project)) return { ok:false, error:'Project has an interrupted Git operation or cannot be read' };
  if (!st.clean && !(opts && opts.allowDirty)) {
    return { ok: false, error: 'Commit or stash project changes before merge.', files: st.files };
  }
  if (task.worktreeDir) {
    const dirty = await status(task.worktreeDir);
    if (dirty.error || await repoBusy(task.worktreeDir)) return {ok:false,error:'Worktree has an interrupted Git operation or cannot be read'};
    if (!dirty.clean) {
      const c = await commitWorktree(task, (opts && opts.message) || `agent(${task.account}): ${task.title || task.id}`);
      if (!c.ok) return c;
    }
  }
  const r = await git(['merge', '--no-ff', '-m', `merge ${task.branch}`, task.branch], { cwd: project, account: task.account, timeout: 180000 });
  if (!r.ok) {
    const conflicts = (await git(['diff', '--name-only', '--diff-filter=U'], { cwd: project })).stdout.split(/\r?\n/).filter(Boolean);
    await git(['merge', '--abort'], { cwd: project, account: task.account });
    return { ok: false, error: 'Conflict during merge, operation cancelled', conflicts };
  }
  log.info(`Merge ${task.branch} → ${path.basename(project)}`);
  return { ok: true, output: r.stdout.trim() };
}

async function rebaseTask(task) {
  const dir = task.worktreeDir;
  if (!dir) return { ok: false, error: 'No worktree for rebase' };
  const dirty = await status(dir);
  if (dirty.error || await repoBusy(dir)) return {ok:false,error:'Worktree has an interrupted Git operation or cannot be read'};
  if (!dirty.clean) {
    const c = await commitWorktree(task, `agent(${task.account}): before rebase`);
    if (!c.ok) return c;
  }
  const base = await head(task.project);
  if (!base) return { ok: false, error: 'Could not detect HEAD project' };
  const r = await git(['rebase', base], { cwd: dir, account: task.account, timeout: 180000 });
  if (!r.ok) {
    const conflicts = (await git(['diff', '--name-only', '--diff-filter=U'], { cwd: dir })).stdout.split(/\r?\n/).filter(Boolean);
    await git(['rebase', '--abort'], { cwd: dir, account: task.account });
    return { ok: false, error: 'Conflict during rebase, operation cancelled', conflicts };
  }
  return { ok: true, output: r.stdout.trim() };
}

async function discardTask(task) {
  const project = task.project;
  if (!task.worktreeDir || !task.branch) return { ok: false, error: 'Task has no worktree' };
  if (fs.existsSync(task.worktreeDir)) {
    const removed = await removeWorktree(task);
    if (!removed.ok) return removed;
  }
  const deleted = await git(['branch', '-D', task.branch], { cwd: project, account: task.account });
  if (!deleted.ok) return { ok: false, error: deleted.error };
  log.info(`Worktree cancelled: ${task.branch || task.id}`);
  return { ok: true };
}

function merge(task,opts) { return guarded(task,()=>mergeTask(task,opts)); }
function rebase(task) { return guarded(task,()=>rebaseTask(task)); }
function discard(task) { return guarded(task,()=>discardTask(task)); }

async function details(task) {
  const dir = task.worktreeDir || task.project;
  const base = task.baseSha || null;
  const st = await status(dir);
  const files = await changedFiles(dir, base);
  const stat = await diffStat(dir, base);
  const num = await numstat(dir, base);
  const commits = await git(['log', '--oneline', (base || 'HEAD~1') + '..HEAD'], { cwd: dir, account: task.account });
  return {
    dir, branch: task.branch || null, base,
    dirty: !st.clean, status: st.files, files, stat, numstat: num,
    commits: commits.ok ? commits.stdout.split(/\r?\n/).filter(Boolean) : [],
    added: num.reduce((s, x) => s + x.added, 0),
    deleted: num.reduce((s, x) => s + x.deleted, 0)
  };
}

async function overlaps(project, files, excludeId) {
  const { tasks } = require('./state');
  const out = [];
  const mine = new Set(files);
  for (const t of tasks()) {
    if (t.id === excludeId) continue;
    if (!t.worktreeDir || t.project !== project) continue;
    if (!['queued', 'running', 'review', 'done'].includes(t.status)) continue;
    if (!fs.existsSync(t.worktreeDir)) continue;
    const other = await changedFiles(t.worktreeDir, t.baseSha);
    const common = other.filter(f => mine.has(f));
    if (common.length) out.push({ task: t.id, account: t.account, files: common });
  }
  return out;
}

// Resolve the effective identity without creating a repository or any commits.
async function verifyIdentity(account) {
  const dir = ensureProfile(account).base;
  const result = await git(['var', 'GIT_AUTHOR_IDENT'], { cwd: dir, account });
  const match = result.stdout.match(/^(.+) <([^>]+)> /);
  if (!result.ok || !match) return { ok: false, error: result.error || 'Missing Git identity' };
  return { ok: true, name: match[1], email: match[2] };
}

module.exports = {
  git, isRepo, repoRoot, head, status, changedFiles, diffStat, numstat,
  worktreeDir, createWorktree, removeWorktree, commitWorktree,
  merge, rebase, discard, details, overlaps, verifyIdentity
};
