'use strict';
const { AGENT_IDS } = require('./paths');
const S = require('./state');
const quota = require('./quota');
const git = require('./git');
const supervisor = require('./supervisor');
const auth = require('./auth');
const log = require('./log');

let timer = null;
let ticking = false;

// Достоверно плохой статус для выбора СВОБОДНОГО аккаунта в bestAgent:
// нет токена или токен истёк (auth.tokenInfo), последняя проба завершилась
// needLogin=true (auth.cache: 401/нет токена, core/auth.js probeInference),
// либо не читается БД квоты (quota.status().dbError, core/quota.js).
// На объекте агента (core/state.js) auth-полей нет — authState живёт только
// в core/server.js, поэтому здесь синхронно читаем auth.tokenInfo/cache,
// без сетевой пробы. Нет данных (кэш пуст, expired=null, проба
// unknown/network с needLogin=false) — НЕ плохо: локальный инструмент,
// задачи из-за отсутствия пробы не блокируем.
function authBad(a, st) {
  if (st && st.dbError) return true;
  let ti = null;
  try { ti = auth.tokenInfo(a); } catch { ti = null; }
  if (ti && (ti.present === false || ti.expired === true)) return true;
  const c = auth.cache.get(a);
  if (c && c.needLogin === true) {
    // Файл токена обновился после пробы (перелогин) — запись кэша устарела.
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
    if (!ag || ag.status === 'working') continue;
    const st = quota.status(a);
    if (st.limited) continue;
    const score = st.remaining;
    if (authBad(a, st)) {
      if (!bestBad || score > bestBad.score) bestBad = { agent: a, score };
    } else if (!best || score > best.score) best = { agent: a, score };
  }
  // Есть хотя бы один годный/неопределённый — плохих не выбираем. Если все
  // кандидаты плохие, прежнее поведение: лучший по остатку квоты.
  const pick = best || bestBad;
  return pick ? pick.agent : null;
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

// After an await in dispatch (prepareWorktree, jitter) the in-memory task
// snapshot may be stale: supervisor.cancel() may have marked the task
// cancelled in state meanwhile. Re-read fresh status; dispatch may only
// proceed while the task is still queued. A missing task keeps the old
// behaviour (no fresh status to block on).
function isNoLongerQueued(taskId) {
  const cur = S.task(taskId);
  return !!cur && cur.status !== 'queued';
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
  // Cancelled (or otherwise no longer queued) during prepareWorktree:
  // abort before prep handling / dequeue / status writes below overwrite
  // the terminal status. Nothing is occupied yet besides a possible
  // worktree (kept on the cancelled task, as on any pre-start cancel);
  // agent was never marked working and no running entry exists.
  if (isNoLongerQueued(task.id)) {
    S.dequeue(task.id);
    log.info(`Задача ${task.id}: отменена во время подготовки — запуск прерван`);
    return;
  }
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
  // Cancelled during the jitter sleep: do not spawn. The task was already
  // dequeued above and cancel() dequeues again harmlessly; its terminal
  // status stays untouched and the agent was never marked working.
  if (isNoLongerQueued(task.id)) {
    S.dequeue(task.id);
    log.info(`Задача ${task.id}: отменена во время ожидания запуска — запуск прерван`);
    return;
  }
  const r = supervisor.start(task);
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
