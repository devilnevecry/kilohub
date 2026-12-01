'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { DIRS, agentEnv, ensureProfile } = require('./paths');
const { ensureDir, writeJson, slug } = require('./util');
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
  const r = await git(['status', '--porcelain=v1'], { cwd: dir });
  const files = r.stdout.split(/\r?\n/).filter(Boolean).map(l => ({ code: l.slice(0, 2), file: l.slice(3) }));
  return { clean: files.length === 0, files, error: r.error };
}

async function changedFiles(dir, base) {
  const set = new Set();
  const st = await status(dir);
  for (const f of st.files) set.add(f.file);
  if (base) {
    const d = await git(['diff', '--name-only', base], { cwd: dir });
    if (d.ok) d.stdout.split(/\r?\n/).filter(Boolean).forEach(f => set.add(f));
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
    return { ok: false, error: 'Проект не является git-репозиторием: ' + project, worktree: false };
  }
  const base = await head(project);
  if (!base) return { ok: false, error: 'В репозитории нет коммитов (HEAD пуст)', worktree: false };
  const branch = `agent/${account}/${task.id}`;
  const dir = worktreeDir(project, task.id);
  ensureDir(path.dirname(dir));
  if (fs.existsSync(dir)) {
    const rm = await git(['worktree', 'remove', '--force', dir], { cwd: project, account });
    if (!rm.ok) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  }
  const exists = await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], { cwd: project, account });
  const args = exists.ok
    ? ['worktree', 'add', dir, branch]
    : ['worktree', 'add', '-b', branch, dir, base];
  const r = await git(args, { cwd: project, account, timeout: 120000 });
  if (!r.ok) return { ok: false, error: r.error || 'git worktree add не удался', worktree: false };
  log.info(`Worktree создан: ${branch} → ${dir}`);
  return { ok: true, dir, branch, base, worktree: true };
}

async function removeWorktree(task, opts) {
  const project = (opts && opts.project) || task.project;
  const dir = task.worktreeDir || (task.worktree ? worktreeDir(project, task.id) : null);
  if (!dir) return { ok: true };
  const r = await git(['worktree', 'remove', '--force', dir], { cwd: project, account: task.account, timeout: 60000 });
  try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return { ok: true, removed: dir, note: r.error || null };
}

async function commitWorktree(task, message) {
  const dir = task.worktreeDir;
  if (!dir) return { ok: false, error: 'Нет worktree' };
  await git(['add', '-A'], { cwd: dir, account: task.account });
  const r = await git(['commit', '-m', message || `agent(${task.account}): ${task.id}`], { cwd: dir, account: task.account });
  if (!r.ok && !/nothing to commit/i.test(r.stdout + r.stderr)) return { ok: false, error: r.error };
  return { ok: true };
}

async function merge(task, opts) {
  const project = task.project;
  if (!task.branch) return { ok: false, error: 'У задачи нет ветки' };
  const st = await status(project);
  if (!st.clean && !(opts && opts.allowDirty)) {
    return { ok: false, error: 'В проекте есть незакоммиченные изменения. Закоммить или спрячь их перед merge.', files: st.files };
  }
  if (task.worktreeDir) {
    const dirty = await status(task.worktreeDir);
    if (!dirty.clean) {
      const c = await commitWorktree(task, (opts && opts.message) || `agent(${task.account}): ${task.title || task.id}`);
      if (!c.ok) return c;
    }
  }
  const r = await git(['merge', '--no-ff', '-m', `merge ${task.branch}`, task.branch], { cwd: project, account: task.account, timeout: 180000 });
  if (!r.ok) {
    const conflicts = (await git(['diff', '--name-only', '--diff-filter=U'], { cwd: project })).stdout.split(/\r?\n/).filter(Boolean);
    await git(['merge', '--abort'], { cwd: project, account: task.account });
    return { ok: false, error: 'Конфликт при merge, операция отменена', conflicts };
  }
  log.info(`Merge ${task.branch} → ${path.basename(project)}`);
  return { ok: true, output: r.stdout.trim() };
}

async function rebase(task) {
  const dir = task.worktreeDir;
  if (!dir) return { ok: false, error: 'Нет worktree для rebase' };
  const dirty = await status(dir);
  if (!dirty.clean) {
    const c = await commitWorktree(task, `agent(${task.account}): перед rebase`);
    if (!c.ok) return c;
  }
  const base = await head(task.project);
  if (!base) return { ok: false, error: 'Не удалось определить HEAD проекта' };
  const r = await git(['rebase', base], { cwd: dir, account: task.account, timeout: 180000 });
  if (!r.ok) {
    const conflicts = (await git(['diff', '--name-only', '--diff-filter=U'], { cwd: dir })).stdout.split(/\r?\n/).filter(Boolean);
    await git(['rebase', '--abort'], { cwd: dir, account: task.account });
    return { ok: false, error: 'Конфликт при rebase, операция отменена', conflicts };
  }
  return { ok: true, output: r.stdout.trim() };
}

async function discard(task) {
  const project = task.project;
  const dir = task.worktreeDir || (task.worktree ? worktreeDir(project, task.id) : null);
  if (dir) {
    await git(['worktree', 'remove', '--force', dir], { cwd: project, account: task.account });
    try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  if (task.branch) await git(['branch', '-D', task.branch], { cwd: project, account: task.account });
  log.info(`Worktree отменён: ${task.branch || task.id}`);
  return { ok: true };
}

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

async function testCommit(account) {
  ensureProfile(account);
  const dir = path.join(DIRS.gitTest, account);
  ensureDir(dir);
  const file = path.join(dir, 'README.md');
  if (!fs.existsSync(path.join(dir, '.git'))) {
    const init = await git(['init', '-b', 'main'], { cwd: dir, account });
    if (!init.ok) return { ok: false, error: init.error };
  }
  fs.writeFileSync(file, '# Git test for ' + account + '\n\n' + new Date().toISOString() + '\n', 'utf8');
  await git(['add', '-A'], { cwd: dir, account });
  const msg = 'test: profile identity ' + account + ' ' + Date.now();
  const c = await git(['commit', '-m', msg], { cwd: dir, account });
  const logr = await git(['log', '-1', '--format=%an|%ae|%s'], { cwd: dir, account });
  const parts = logr.stdout.trim().split('|');
  const cfg = require('./paths').writeGitConfig(account);
  const out = {
    ok: c.ok || /nothing to commit/i.test(c.stdout + c.stderr),
    dir, name: parts[0] || null, email: parts[1] || null, message: parts[2] || null,
    expected: cfg, error: c.ok ? null : c.error
  };
  writeJson(path.join(dir, 'result.json'), out);
  return out;
}

module.exports = {
  git, isRepo, repoRoot, head, status, changedFiles, diffStat, numstat,
  worktreeDir, createWorktree, removeWorktree, commitWorktree,
  merge, rebase, discard, details, overlaps, testCommit
};
