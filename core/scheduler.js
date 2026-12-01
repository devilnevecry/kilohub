'use strict';
const { AGENT_IDS } = require('./paths');
const S = require('./state');
const quota = require('./quota');
const git = require('./git');
const supervisor = require('./supervisor');
const log = require('./log');

let timer = null;
let ticking = false;

function bestAgent(exclude) {
  let best = null;
  for (const a of AGENT_IDS) {
    if (exclude && exclude.includes(a)) continue;
    const ag = S.agent(a);
    if (!ag || ag.status === 'working') continue;
    const st = quota.status(a);
    if (st.limited) continue;
    const score = st.remaining;
    if (!best || score > best.score) best = { agent: a, score };
  }
  return best ? best.agent : null;
}

function moveQueueFromLimited() {
  for (const task of S.queuedTasks()) {
    if (task.pin) continue;
    const st = quota.status(task.account);
    if (!st.limited) continue;
    const target = bestAgent([task.account]);
    if (!target) continue;
    const prev = task.account;
    S.updateTask(task.id, { account: target, reassignedFrom: [...(task.reassignedFrom || []), prev] });
    log.warn(`Задача ${task.id}: ${prev} исчерпан, перенесена на ${target}`);
    S.emit('queue-move', { taskId: task.id, from: prev, to: target });
  }
}

async function prepareWorktree(task) {
  const a = S.agent(task.account);
  const auto = (S.get().settings || {}).autoWorktree !== false;
  const want = task.worktree !== undefined ? task.worktree : (a.worktree !== false && auto);
  if (!want) return { ok: true, worktree: false };
  if (!(await git.isRepo(task.project))) return { ok: true, worktree: false, note: 'проект не git-репозиторий' };
  const r = await git.createWorktree(task, { project: task.project });
  if (!r.ok) return { ok: false, error: r.error };
  S.updateTask(task.id, { worktree: true, worktreeDir: r.dir, branch: r.branch, baseSha: r.base }, true);
  const details = await git.details({ ...task, worktreeDir: r.dir, branch: r.branch, baseSha: r.base });
  const overlap = await git.overlaps(task.project, details.files, task.id);
  if (overlap.length) {
    S.updateTask(task.id, { overlaps: overlap }, true);
    log.warn(`Пересечение файлов ${task.id}: ` + overlap.map(o => o.task + ' (' + o.files.join(', ') + ')').join('; '));
    S.emit('overlap', { taskId: task.id, overlaps: overlap });
  }
  return { ok: true, worktree: true, dir: r.dir };
}

async function dispatch(task) {
  if (supervisor.isRunning(task.id)) return;
  if (supervisor.stopRequested()) {
    S.updateTask(task.id, { status: 'cancelled', error: 'Остановлено по флагу STOP', endedAt: Date.now() });
    S.updateAgent(task.account, { status: 'idle', lastError: 'Остановлено по флагу STOP' }, true);
    log.info(`Задача ${task.id}: остановлена по флагу STOP`);
    return;
  }
  const st = quota.status(task.account);
  if (st.limited) return;
  const prep = await prepareWorktree(task);
  if (!prep.ok) {
    S.updateTask(task.id, { status: 'error', error: prep.error, endedAt: Date.now() });
    S.updateAgent(task.account, { status: 'error', lastError: prep.error }, true);
    log.error(`Задача ${task.id}: ${prep.error}`);
    return;
  }
  if (prep.note) S.updateTask(task.id, { note: prep.note }, true);
  S.dequeue(task.id);
  S.updateTask(task.id, { status: 'queued' }, true);
  // Jitter 0-10s when several tasks start on the same model, so a shared
  // free-model upstream quota is not hit by a simultaneous burst.
  const isFree = String(task.model || '').includes(':free');
  const sameModel = isFree && (S.queuedTasks().some(t => t.id !== task.id && t.model === task.model)
    || Object.values(supervisor.activeTasks()).length > 0);
  if (sameModel && !process.env.NK_DISABLE_JITTER) {
    const jitter = Math.floor(Math.random() * 10000);
    if (jitter) await new Promise(r => setTimeout(r, jitter));
  }
  const r = supervisor.start(task);
  if (!r.ok) {
    S.updateTask(task.id, { status: 'error', error: r.error, endedAt: Date.now() });
    S.dequeue(task.id);
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    moveQueueFromLimited();
    for (const aid of AGENT_IDS) {
      if (supervisor.activeTasks && Object.values(supervisor.activeTasks()).length) {
        // per-agent check below is enough
      }
      const a = S.agent(aid);
      if (!a || a.status === 'working') continue;
      if (quota.status(aid).limited) continue;
      let task = S.queuedTasks().find(t => t.account === aid);
      if (!task) {
        const autoTask = S.queuedTasks().find(t => t.account === 'auto');
        if (autoTask) {
          const target = bestAgent([]);
          if (target) {
            S.updateTask(autoTask.id, { account: target });
            task = autoTask;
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
