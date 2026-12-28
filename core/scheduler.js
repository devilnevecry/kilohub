'use strict';
const { AGENT_IDS } = require('./paths');
const path = require('path');
const fs = require('fs');
const S = require('./state');
const quota = require('./quota');
const git = require('./git');
const supervisor = require('./supervisor');
const auth = require('./auth');
const log = require('./log');

let timer = null;
let ticking = false;

// Prefer usable profiles. A network error or empty cache is inconclusive.
function authBad(a, st) {
  if (st && st.dbError) return true;
  let ti = null;
  try { ti = auth.tokenInfo(a); } catch { ti = null; }
  if (ti && (ti.present === false || ti.expired === true)) return true;
  const c = auth.cache.get(a);
  if (c && c.needLogin === true) {
    if (ti && ti.mtime && c.at && ti.mtime > c.at) return false;
    return true;
  }
  return false;
}

function bestAgent(exclude) {
  let best = null;
  let bestBad = null;
  for (const a of AGENT_IDS) {
    if (exclude && exclude.includes(a)) continue;
    const ag = S.agent(a);
    if (!ag || ag.status === 'working' || ag.orphanPid) continue;
    const st = quota.status(a);
    if (st.limited) continue;
    const score = st.remaining;
    if (authBad(a, st)) {
      if (!bestBad || score > bestBad.score) bestBad = { agent: a, score };
    } else if (!best || score > best.score) best = { agent: a, score };
  }
  const pick = best || (process.env.NK_FAKE_KILO === '1' ? bestBad : null);
  return pick ? pick.agent : null;
}

function moveQueueFromLimited() {
  for (const task of S.queuedTasks()) {
    if (task.pin !== false) continue;
    const st = quota.status(task.account);
    if (!st.limited) continue;
    const target = bestAgent([task.account]);
    if (!target) continue;
    const prev = task.account;
    S.updateTask(task.id, { account: target, reassignedFrom: [...(task.reassignedFrom || []), prev] });
    log.warn(`New task ${task.id}: ${prev} exhausted, moved to ${target}`);
    S.emit('queue-move', { taskId: task.id, from: prev, to: target });
  }
}

async function prepareWorktree(task) {
  const a = S.agent(task.account);
  const auto = (S.get().settings || {}).autoWorktree !== false;
  const want = task.worktree !== undefined ? task.worktree : (a.worktree !== false && auto);
  if (!want) return { ok: true, worktree: false };
  if (!(await git.isRepo(task.project))) return { ok: true, worktree: false, note: 'project is not a Git repository' };
  const r = await git.createWorktree(task, { project: task.project });
  if (!r.ok) return { ok: false, error: r.error };
  S.updateTask(task.id, { worktree: true, worktreeDir: r.dir, branch: r.branch, baseSha: r.base }, true);
  const details = await git.details({ ...task, worktreeDir: r.dir, branch: r.branch, baseSha: r.base });
  const overlap = await git.overlaps(task.project, details.files, task.id);
  if (overlap.length) {
    S.updateTask(task.id, { overlaps: overlap }, true);
    log.warn(`Overlapping files ${task.id}: ` + overlap.map(o => o.task + ' (' + o.files.join(', ') + ')').join('; '));
    S.emit('overlap', { taskId: task.id, overlaps: overlap });
  }
  return { ok: true, worktree: true, dir: r.dir };
}

// After an await in dispatch (prepareWorktree, jitter) the in-memory task
// snapshot may be stale: supervisor.cancel() may have marked the task
// cancelled in state meanwhile. Re-read fresh status; dispatch may only
// proceed while the task is still queued. A missing task keeps the old
// behaviour (no fresh status to block on).
function isNoLongerQueued(taskId) {
  const cur = S.task(taskId);
  return !cur || cur.status !== 'queued';
}

function normalizedProject(dir) {
  try { dir = fs.realpathSync(dir); } catch { dir = path.resolve(dir || '.'); }
  return process.platform === 'win32' ? dir.toLowerCase() : dir;
}

function directConflict(task, prep) {
  if (prep.worktree) return false;
  const target = normalizedProject(task.project);
  return S.get().tasks.some(t => {
    if (t.id === task.id || t.status !== 'running' || t.worktreeDir) return false;
    const other = normalizedProject(t.project);
    return other === target || other.startsWith(target + path.sep) || target.startsWith(other + path.sep);
  });
}

async function dispatch(task) {
  if (supervisor.isRunning(task.id)) return;
  if (supervisor.stopRequested()) {
    S.updateTask(task.id, { status: 'cancelled', error: 'Stopped by flag STOP', endedAt: Date.now() });
    S.updateAgent(task.account, { status: 'idle', lastError: 'Stopped by flag STOP' }, true);
    S.dequeue(task.id);
    log.info(`New task ${task.id}: stopped by flag STOP`);
    return;
  }
  const st = quota.status(task.account);
  if (st.limited) return;
  const prep = await prepareWorktree(task);
  // Cancelled (or otherwise no longer queued) during prepareWorktree:
  // abort before prep handling / dequeue / status writes below overwrite
  // the terminal status. Nothing is occupied yet besides a possible
  // worktree (kept on the cancelled task, as on any pre-start cancel);
  // agent was never marked working and no running entry exists.
  if (isNoLongerQueued(task.id)) {
    S.dequeue(task.id);
    log.info(`New task ${task.id}: cancelled during preparation`);
    return;
  }
  if (!prep.ok) {
    S.updateTask(task.id, { status: 'error', error: prep.error, endedAt: Date.now() });
    S.updateAgent(task.account, { status: 'error', lastError: prep.error }, true);
    S.dequeue(task.id);
    log.error(`New task ${task.id}: ${prep.error}`);
    return;
  }
  if (prep.note) S.updateTask(task.id, { note: prep.note, worktree: prep.worktree });
  // Keep shared, non-worktree folders single-writer. Don't dequeue until
  // the process has actually started, so a crash cannot lose queued work.
  if (directConflict(task, prep)) return;
  // Jitter 0-10s when several tasks start on the same model, so a shared
  // free-model upstream quota is not hit by a simultaneous burst.
  const isFree = String(task.model || '').includes(':free');
  const sameModel = isFree && (S.queuedTasks().some(t => t.id !== task.id && t.model === task.model)
    || Object.values(supervisor.activeTasks()).length > 0);
  if (sameModel && !process.env.NK_DISABLE_JITTER) {
    const jitter = Math.floor(Math.random() * 10000);
    if (jitter) await new Promise(r => setTimeout(r, jitter));
  }
  // Cancelled during the jitter sleep: do not spawn. The task was already
  // retained in the queue until spawn; cancel() dequeues it and its terminal
  // status stays untouched and the agent was never marked working.
  if (isNoLongerQueued(task.id)) {
    S.dequeue(task.id);
    log.info(`New task ${task.id}: cancelled while waiting to start`);
    return;
  }
  task = S.task(task.id);
  if (!task || S.agent(task.account)?.status === 'working') return;
  const r = supervisor.start(task);
  if (r.ok) S.dequeue(task.id);
  if (!r.ok) {
    if (r.cancelled || r.terminal) {
      // start() refused a terminal/cancelled task (incl. STOP): preserve
      // its status instead of overwriting it with 'error'.
      S.dequeue(task.id);
      return;
    }
    S.updateTask(task.id, { status: 'error', error: r.error, endedAt: Date.now() });
    S.dequeue(task.id);
  }
}

async function tick() {
  if (ticking || !S.get().queue.length) return;
  ticking = true;
  try {
    moveQueueFromLimited();
    for (const aid of AGENT_IDS) {
      const a = S.agent(aid);
      if (!a || a.status === 'working' || a.orphanPid) continue;
      if (quota.status(aid).limited) continue;
      let task = S.queuedTasks().find(t => t.account === aid);
      if (!task) {
        const autoTask = S.queuedTasks().find(t => t.account === 'auto');
        if (autoTask) {
          const target = bestAgent([]);
          if (target === aid) {
            task = S.updateTask(autoTask.id, { account: target });
          }
        }
      }
      if (!task) continue;
      if (supervisor.isRunning(task.id)) continue;
      await dispatch(task);
    }
  } catch (e) {
    log.error('scheduler: ' + e.message);
  } finally {
    ticking = false;
  }
}

function start() {
  if (timer) return;
  timer = setInterval(() => { tick().catch(() => {}); }, 1500);
  if (timer.unref) timer.unref();
  setTimeout(() => tick().catch(() => {}), 800);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, tick, bestAgent, prepareWorktree, dispatch };
