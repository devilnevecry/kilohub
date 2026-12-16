'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DIRS, findKiloBin, agentEnv, ensureProfile } = require('./paths');
const { ensureDir, readJson, writeJson, appendLine, redact, truncate } = require('./util');
const S = require('./state');
const quota = require('./quota');
const log = require('./log');
const telegram = require('./telegram');

const running = new Map(); // taskId -> { child, timer, startedAt, cancelled }
const STOP_FILE = path.join(DIRS.data, 'STOP');
let stopping = false;

function stopRequested() { try { return fs.existsSync(STOP_FILE); } catch { return false; } }
function clearStop() { try { fs.rmSync(STOP_FILE, { force: true }); } catch { /* best effort */ } }
function requestStop() { try { fs.writeFileSync(STOP_FILE, new Date().toISOString() + '\n', 'utf8'); } catch { /* best effort */ } }
function setStopping(v) { stopping = !!v; }
function isStopping() { return stopping; }

function activeFile(agent) { return path.join(DIRS.active, agent + '.json'); }

function taskLogFile(taskId) { return path.join(DIRS.taskLogs, taskId + '.log'); }

function writeActive(agent, taskId, pid) {
  ensureDir(DIRS.active);
  try { writeJson(activeFile(agent), { taskId, pid, startedAt: Date.now() }); } catch {}
}

function clearActive(agent, taskId) {
  try {
    const cur = readJson(activeFile(agent), null);
    if (!cur || cur.taskId === taskId) fs.rmSync(activeFile(agent), { force: true });
  } catch {}
}

// Real path of p with symlinks resolved. If p (or its tail) does not exist
// yet, resolve the deepest existing ancestor and re-append the remainder, so
// a symlinked ancestor is still honoured; fall back to plain resolve only
// if no ancestor can be realpath'd at all.
function realPathOrResolve(p) {
  const abs = path.resolve(p);
  let cur = abs;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function assertSafeCwd(cwd) {
  const abs = path.resolve(cwd || '.');
  const absReal = realPathOrResolve(abs);
  for (const root of [DIRS.profiles, DIRS.data]) {
    const r = path.resolve(root);
    const rReal = realPathOrResolve(r);
    const inside = (p, rootPath) => p === rootPath || p.startsWith(rootPath + path.sep);
    // Lexical check preserves the original behaviour/message; the realpath
    // check additionally catches a symlink from an allowed project dir
    // pointing into profiles/ or data/.
    if (inside(abs, r) || inside(absReal, rReal)) {
      throw new Error('Рабочий каталог задачи не может находиться внутри ' + r + ': укажи каталог проекта пользователя вне profiles/ и data/');
    }
  }
}

// Cap for a single incomplete stdout line (no '\n' yet). A child spewing one
// endless line must not grow this buffer without bound.
const STDOUT_LINE_MAX = 1024 * 1024;
const STDOUT_LINE_TAIL = 64 * 1024;

function detectLimit(text) {
  const s = String(text || '');
  return /(^|\D)429(\D|$)/.test(s) || /rate.?limit/i.test(s) || /too many requests/i.test(s) || /quota (exceeded|exhausted)/i.test(s) || /usage limit/i.test(s);
}

function appendLog(task, kind, text) {
  const line = '[' + new Date().toISOString() + '] ' + (kind ? kind + ' ' : '') + redact(text);
  try { appendLine(taskLogFile(task.id), line); } catch {}
  const file = taskLogFile(task.id);
  try {
    if (fs.statSync(file).size > 8 * 1024 * 1024) {
      const old = file + '.1';
      try { fs.rmSync(old, { force: true }); } catch {}
      fs.renameSync(file, old);
    }
  } catch {}
}

function emitOutput(task, kind, text) {
  const clean = redact(text);
  S.emit('task-output', { taskId: task.id, account: task.account, kind, text: truncate(clean, 20000), at: Date.now() });
}

function appendOutput(task, text, limit) {
  const cur = redact((task.output || '') + text);
  S.updateTask(task.id, { output: cur.length > (limit || 24000) ? cur.slice(-(limit || 24000)) : cur }, true);
}

function isTransientError(errorMsg) {
  const msg = String(errorMsg || '').toLowerCase();
  if (/401|403|unauthorized|invalid.?token|invalid.?key|invalid.?credentials|authentication.?required|permission.?denied/.test(msg)) return false;
  if (/429|rate.?limit|too.?many.?requests|quota.?(exceeded|exhausted)|usage.?limit/.test(msg)) return true;
  if (/5[0-9]{2}|server.?error|internal.?error|bad.?gateway|service.?unavailable|gateway.?timeout/.test(msg)) return true;
  if (/timeout|timed.?out|ETIMEDOUT|ECONNRESET|ENOTFOUND|EHOSTUNREACH|network|socket.?hang.?up/.test(msg)) return true;
  return false;
}

// Free/busy provider models (e.g. Particle AI) report "temporarily rate-limited
// upstream". Kilo CLI already retries internally — the panel must add at most
// ONE retry with a >=30s pause, then fall back to another model/provider.
function isFreeModelRateLimit(errorMsg) {
  const msg = String(errorMsg || '').toLowerCase();
  return /rate.?limit(?:ed)?\s+upstream|temporarily rate.limited|particle\s*ai.*rate|free\s+model.*(rate|overload|busy)/.test(msg);
}

// Base delay and cap are configurable for tests (milliseconds) and production.
function retryBaseMs() {
  const n = Number(process.env.NK_RETRY_BASE_MS);
  return Number.isFinite(n) && n > 0 ? n : 2000;
}
function retryMax() {
  const n = Number(process.env.NK_RETRY_MAX);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}
function retryDelay(attempt, baseMs) {
  const base = (baseMs || retryBaseMs()) * Math.pow(2, attempt);
  const jitter = Math.random() * base * 0.3;
  const cap = Math.max(retryBaseMs(), Number(process.env.NK_RETRY_CAP_MS) || 30000);
  return Math.min(base + jitter, cap);
}

function scheduleRetry(task, attempt) {
  const t = S.task(task.id);
  if (!t || t.status !== 'error') return;
  const freeLimit = isFreeModelRateLimit(t.error || '');
  const maxRetries = freeLimit ? 1 : retryMax();
  const used = Number.isFinite(attempt) ? attempt : (t.retryCount || 0);
  if (used >= maxRetries) {
    if (freeLimit) {
      // Try a different model/provider of the same account before giving up.
      try {
        const providers = require('./providers');
        const current = providers.getProviderConfigForAccount(task.account);
        const alternatives = providers.getAllProviderConfigsForAccount(task.account)
          .filter(c => !current || c.model !== current.model || c.provider.id !== current.provider.id);
        if (alternatives.length) {
          const alt = alternatives[0];
          S.addTask({
            title: t.title, prompt: t.prompt, account: task.account,
            role: t.role, model: alt.model, variant: alt.binding && alt.binding.variant,
            project: t.project, worktree: t.worktree, status: 'queued',
            source: 'fallback', createdBy: 'ui', retryOf: t.id,
            note: 'fallback после rate-limit бесплатной модели'
          });
          S.updateTask(task.id, { error: (t.error || '') + '\nБесплатная модель перегружена — выбран fallback: ' + alt.model });
          require('./scheduler').tick().catch(() => {});
          return;
        }
      } catch {}
    }
    S.updateTask(task.id, { error: (t.error || '') + `\nПревышено макс. число повторов (${maxRetries})` });
    return;
  }
  // A 429 marks the account limited; wait until the limit expires as well,
  // otherwise scheduler.tick() would skip the retry forever.
  // Free-model overload: exactly >=30s (plus small jitter), no stacked retries.
  let delay = freeLimit ? 30000 + Math.floor(Math.random() * 10000) : retryDelay(used);
  try {
    const ag = S.agent(task.account);
    const limitedUntil = Number(ag && ag.quota && ag.quota.limitedUntil) || 0;
    if (limitedUntil > Date.now()) delay = Math.max(delay, limitedUntil - Date.now() + 500);
  } catch {}
  const retryAt = Date.now() + Math.round(delay);
  log.info(`Планирую повтор задачи ${task.id} через ${Math.round(delay)} мс (попытка ${used + 1}/${maxRetries})`);
  S.updateTask(task.id, { retryCount: used + 1, retryAt });
  const timer = setTimeout(() => {
    retryTimers.delete(task.id);
    const t = S.task(task.id);
    if (!t || t.status !== 'error') return;
    if (t.retryAt && Date.now() + 100 < t.retryAt) {
      // The limit may have been cleared early — do not wait out the full delay.
      let limited = false;
      try { limited = Number(S.agent(task.account).quota.limitedUntil) > Date.now(); } catch {}
      if (limited || retryTimers.has(task.id + ':recheck')) return;
      const again = setTimeout(() => {
        retryTimers.delete(task.id + ':recheck');
        const cur = S.task(task.id);
        if (cur && cur.status === 'error') {
          S.updateTask(task.id, { status: 'queued', retryAt: null });
          S.enqueue(task.id);
          require('./scheduler').tick().catch(() => {});
        }
      }, 300);
      retryTimers.set(task.id + ':recheck', again);
      if (again.unref) again.unref();
      return;
    }
    S.updateTask(task.id, { status: 'queued', retryAt: null });
    S.enqueue(task.id);
    require('./scheduler').tick().catch(() => {});
  }, delay);
  retryTimers.set(task.id, timer);
  if (timer.unref) timer.unref();
}

const retryTimers = new Map();

// Called when a quota limit is cleared early: pull forward pending retries
// that were waiting out an expired limit instead of the backoff itself.
function rescheduleRetries(accountId) {
  for (const t of S.get().tasks) {
    if (t.status !== 'error' || !t.retryAt || t.retryAt <= Date.now()) continue;
    if (accountId && t.account !== accountId) continue;
    const old = retryTimers.get(t.id);
    if (old) { clearTimeout(old); retryTimers.delete(t.id); }
    const recheck = retryTimers.get(t.id + ':recheck');
    if (recheck) { clearTimeout(recheck); retryTimers.delete(t.id + ':recheck'); }
    const timer = setTimeout(() => {
      retryTimers.delete(t.id);
      const cur = S.task(t.id);
      if (!cur || cur.status !== 'error') return;
      S.updateTask(t.id, { status: 'queued', retryAt: null });
      S.enqueue(t.id);
      require('./scheduler').tick().catch(() => {});
    }, 300);
    retryTimers.set(t.id, timer);
    if (timer.unref) timer.unref();
  }
}

// Re-arm persisted retries after a panel restart (timers live in memory only).
function restorePendingRetries() {
  for (const t of S.get().tasks) {
    if (t.status !== 'error' || !t.retryAt || !isTransientError(t.error)) continue;
    const remaining = Math.max(0, t.retryAt - Date.now());
    if (t.retryCount >= retryMax()) continue;
    log.info(`Восстанавливаю отложенный повтор задачи ${t.id} через ${Math.round(remaining)} мс`);
    const timer = setTimeout(() => {
      retryTimers.delete(t.id);
      const cur = S.task(t.id);
      if (!cur || cur.status !== 'error') return;
      S.updateTask(t.id, { status: 'queued', retryAt: null });
      S.enqueue(t.id);
      require('./scheduler').tick().catch(() => {});
    }, remaining);
    retryTimers.set(t.id, timer);
    if (timer.unref) timer.unref();
  }
}

function killTree(pid) { require('./proc').killTree(pid); }

function keyForStep(part, ev) {
  return part && part.messageID ? part.messageID : (ev && ev.sessionID ? ev.sessionID + ':' + (ev.timestamp || Date.now()) : null);
}

function handleEvent(task, ev) {
  if (!ev || typeof ev !== 'object') return;
  const type = ev.type;
  if (type === 'text') {
    const text = ev.part && ev.part.text;
    if (text) {
      appendOutput(task, text);
      emitOutput(task, 'text', text);
      // Kilo asks for input in plain text; notify once per task via the
      // Telegram aggregator (dedup happens there).
      if (/(нужен ввод|требуется ввод|нужно подтверждение|please confirm|awaiting (your )?input|do you want to proceed|y\/n\?)/i.test(text)) {
        try {
          require('./telegram').notify('task_need_input', {
            account: task.account, taskId: task.id,
            prompt: String(text).replace(/\s+/g, ' ').slice(0, 300)
          });
        } catch {}
      }
    }
    return;
  }
  if (type === 'reasoning') {
    const text = ev.part && ev.part.text;
    if (text) emitOutput(task, 'reasoning', text);
    return;
  }
  if (type === 'tool_use') {
    const p = ev.part || {};
    const tool = p.tool || 'tool';
    const st = p.state || {};
    const title = st.title || st.status || '';
    const t = S.task(task.id);
    if (t) S.updateTask(task.id, { tool, toolStatus: st.status || null, lastActivityAt: Date.now() }, true);
    emitOutput(task, 'tool', tool + (title ? ': ' + title : '') + (st.status ? ' [' + st.status + ']' : ''));
    appendLog(task, 'tool', tool + ' ' + (title || ''));
    S.emit('task-tool', { taskId: task.id, account: task.account, tool, status: st.status, title });
    return;
  }
  if (type === 'step_start') {
    emitOutput(task, 'step', 'шаг модели…');
    return;
  }
  if (type === 'step_finish') {
    const p = ev.part || {};
    const tokens = p.tokens || {};
    const total = Number(tokens.total) || (Number(tokens.input || 0) + Number(tokens.output || 0) + Number(tokens.reasoning || 0));
    const t = S.task(task.id);
    if (t) {
      const steps = (t.steps || 0) + 1;
      // Persist a checkpoint after every completed model step. A resumed task
      // reuses the Kilo session and skips the steps already recorded.
      S.updateTask(task.id, {
        steps,
        tokens: (t.tokens || 0) + total,
        checkpointStep: Math.max(t.checkpointStep || 0, steps),
        checkpointData: {
          sessionID: ev.sessionID || t.sessionID || null,
          lastMessageID: keyForStep(p, ev),
          at: Date.now()
        },
        lastActivityAt: Date.now()
      }, true);
    }
    const key = keyForStep(p, ev);
    if (key) quota.recordStep(task.account, key, { total });
    S.emit('task-step', { taskId: task.id, account: task.account, tokens, at: Date.now() });
    return;
  }
  if (type === 'error') {
    const e = ev.error || {};
    const msg = (e.data && e.data.message) || e.message || e.name || JSON.stringify(e).slice(0, 500);
    appendOutput(task, '\n[ошибка] ' + msg + '\n');
    emitOutput(task, 'error', msg);
    appendLog(task, 'error', msg);
    S.updateTask(task.id, { error: redact(String(msg)).slice(0, 2000) }, true);
    if (detectLimit(msg)) quota.markLimit(task.account, 60, '429/limit').catch(() => {});
    // Provider fallback: a bad key marks the current binding as failed so the
    // next config sync picks the next provider by priority for this account.
    if (/401|403|unauthorized|invalid.?token|invalid.?key|invalid.?credentials/i.test(msg)) {
      const providers = require('./providers');
      const cfg = providers.getProviderConfigForAccount(task.account);
      if (cfg && cfg.binding) {
        providers.markBindingFailed(task.account, cfg.binding.id, 5 * 60 * 1000);
        try { require('./config').syncAgent(task.account, { models: null }); } catch {}
        log.info(`Провайдер ${cfg.provider && cfg.provider.id} аккаунта ${task.account} помечен как сбойный — выбран следующий по приоритету`);
      }
    }
    return;
  }
  if (type === 'session' && ev.sessionID) {
    S.updateTask(task.id, { sessionID: ev.sessionID }, true);
  }
}

function start(task) {
  if (running.has(task.id)) return { ok: false, error: 'Задача уже выполняется' };
  // Fresh status from state (the passed task may be a stale snapshot taken
  // before awaits in scheduler.dispatch): never spawn a task that reached a
  // terminal status — cancelled (incl. cancel during prepareWorktree/jitter),
  // done or error. Preserve the existing terminal status untouched.
  const cur = S.task(task.id) || task;
  if (cur && ['done', 'error', 'cancelled'].includes(cur.status)) {
    log.info(`Задача ${task.id}: запуск прерван, статус ${cur.status}`);
    return {
      ok: false,
      cancelled: cur.status === 'cancelled',
      terminal: true,
      error: cur.status === 'cancelled' ? 'Отменено пользователем' : 'Задача уже завершена: ' + cur.status
    };
  }
  if (stopping) return { ok: false, error: 'Пульт останавливается' };
  if (stopRequested()) {
    S.updateTask(task.id, { status: 'cancelled', error: 'Остановлено по флагу STOP', endedAt: Date.now() });
    S.updateAgent(task.account, { status: 'idle', lastError: 'Остановлено по флагу STOP' }, true);
    log.info(`Задача ${task.id}: остановлена по флагу STOP`);
    return { ok: false, cancelled: true, error: 'Остановлено по флагу STOP' };
  }
  const agent = task.account;
  ensureProfile(agent);
  let bin;
  try { bin = findKiloBin(); }
  catch (e) {
    S.updateTask(task.id, { status: 'error', error: e.message, endedAt: Date.now() });
    S.updateAgent(agent, { status: 'error', lastError: e.message }, true);
    log.error('Не найден Kilo CLI: ' + e.message);
    return { ok: false, error: e.message };
  }
  const cwd = task.worktreeDir || task.project;
  try { assertSafeCwd(cwd); }
  catch (e) {
    S.updateTask(task.id, { status: 'error', error: e.message, endedAt: Date.now() });
    S.updateAgent(agent, { status: 'error', lastError: e.message }, true);
    log.error(e.message);
    return { ok: false, error: e.message };
  }
  ensureDir(cwd);
  const cpStep = Number(task.checkpointStep) || 0;
  const cpData = task.checkpointData || null;
  // Continue from a checkpoint: resume the same Kilo session and tell the agent
  // which steps are already done so they are not repeated.
  const prompt = cpStep > 0
    ? `Продолжи задачу с шага ${cpStep + 1}. Шаги 1..${cpStep} уже выполнены, не повторяй их.\n\nИсходная задача:\n${task.prompt}`
    : task.prompt;
  const args = [bin.script, 'run', prompt, '--format', 'json'];
  if (cpStep > 0 && cpData && cpData.sessionID) args.push('--session', cpData.sessionID);
  // Роль `orchestrator` в Kilo зарезервирована встроенным агентом с урезанным
  // набором инструментов (без MCP). Запускаем наш агент `conductor`.
  const kiloAgent = task.role === 'orchestrator' ? 'conductor' : task.role;
  if (kiloAgent) args.push('--agent', kiloAgent);
  if (task.model) args.push('--model', task.model);
  if (task.variant) args.push('--variant', task.variant);
  args.push('--auto', '--title', task.title || ('Kilohub ' + task.id));
  const env = agentEnv(agent);
  env.NK_TASK_ID = task.id;
  const child = spawn(process.execPath, args, {
    cwd, env, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const envTimeout = Number(process.env.NK_TASK_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0
    ? envTimeout
    : Math.max(1, Number((S.get().settings || {}).taskTimeoutMin) || 45) * 60000;
  const entry = { child, startedAt: Date.now(), cancelled: false, timer: null, lastErr: '' };
  running.set(task.id, entry);
  S.updateTask(task.id, {
    status: 'running', startedAt: Date.now(), pid: child.pid, error: null,
    logFile: taskLogFile(task.id), lastActivityAt: Date.now()
  });
  S.updateAgent(agent, { status: 'working', lastError: null, lastTaskId: task.id });
  writeActive(agent, task.id, child.pid);
  appendLog(task, 'start', `pid=${child.pid} cwd=${cwd} agent=${task.role || '-'} model=${task.model || '-'} variant=${task.variant || '-'}`);
  emitOutput(task, 'meta', `Запуск: ${task.role || 'code'} · ${task.model || 'модель по умолчанию'}${task.variant ? ' · ' + task.variant : ''}\n${cwd}`);

  entry.timer = setTimeout(() => {
    appendLog(task, 'timeout', `превышен таймаут ${Math.round(timeoutMs / 60000)} мин`);
    entry.timedOut = true;
    killTree(child.pid);
  }, timeoutMs);
  if (entry.timer.unref) entry.timer.unref();

  let buf = '';
  let bufTruncated = false;
  let stderr = '';
  child.stdout.on('data', d => {
    buf += d.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      bufTruncated = false;
      if (!line) continue;
      let ev = null;
      try { ev = JSON.parse(line); } catch { /* raw output */ }
      if (ev) handleEvent(task, ev);
      else {
        appendOutput(task, line + '\n');
        emitOutput(task, 'raw', line);
        appendLog(task, 'raw', line);
      }
      const cur = S.task(task.id);
      if (cur && cur.error && detectLimit(cur.error)) { /* already marked */ }
    }
    // Incomplete line (no '\n' yet) past the cap: keep only a bounded tail so
    // memory cannot grow without limit, and say so once per overlong line —
    // same best-effort raw/log path as unparseable JSON lines, never throw.
    if (buf.length > STDOUT_LINE_MAX) {
      if (!bufTruncated) {
        const marker = '[stdout обрезан: строка без перевода строки превышает 1 МБ]';
        appendOutput(task, marker + '\n');
        emitOutput(task, 'raw', marker);
        appendLog(task, 'raw', marker);
        bufTruncated = true;
      }
      buf = buf.slice(-STDOUT_LINE_TAIL);
    }
  });
  child.stderr.on('data', d => {
    const s = d.toString('utf8');
    stderr = (stderr + s).slice(-8000);
    const clean = redact(s).trim();
    if (clean) {
      appendLog(task, 'stderr', clean);
      emitOutput(task, 'stderr', clean);
      if (detectLimit(clean)) quota.markLimit(agent, 60, 'stderr').catch(() => {});
    }
  });
  child.on('error', e => {
    entry.lastErr = e.message;
    appendLog(task, 'spawn-error', e.message);
  });
  child.on('close', code => {
    if (buf.trim()) {
      let ev = null;
      try { ev = JSON.parse(buf.trim()); } catch {}
      if (ev) handleEvent(task, ev); else { appendOutput(task, buf); emitOutput(task, 'raw', buf); }
    }
    clearTimeout(entry.timer);
    running.delete(task.id);
    clearActive(agent, task.id);
    const t = S.task(task.id);
    const cancelled = entry.cancelled;
    const timedOut = entry.timedOut;
    let status = code === 0 ? 'done' : 'error';
    if (cancelled) status = 'cancelled';
    if (timedOut) status = 'error';
    let error = null;
    if (status === 'error') {
      error = cancelled ? 'Отменено' : timedOut ? 'Таймаут задачи' : (t && t.error) || entry.lastErr || ('Kilo завершился с кодом ' + code + (stderr ? ': ' + redact(stderr).trim().split(/\r?\n/).slice(-4).join(' ') : ''));
      if (detectLimit(error + '\n' + stderr)) quota.markLimit(agent, 60, 'exit').catch(() => {});
    }
    if (status === 'cancelled') error = 'Отменено пользователем';

    // Оркестратор обязан реально делегировать работу. Модель иногда отвечает
    // планом и завершает процесс без единого вызова hub_delegate — такой
    // результат нельзя считать успешным. Даём одну автоматическую попытку с
    // усиленным требованием делегировать.
    if (status === 'done' && task.role === 'orchestrator' && !orchestratorChildren(task.id).length) {
      status = 'error';
      error = 'Оркестратор завершил работу без делегирования дочерних задач';
      if (!task.orchestrationRetried) {
        try {
          const retry = S.addTask({
            title: task.title, prompt: task.prompt +
              '\n\nВАЖНО: в прошлой попытке ты ответил планом, но НЕ вызвал hub_delegate, и задача провалилась. ' +
              'Сейчас обязательно вызови hub_delegate с wait:true и доведи дочерние задачи до финального статуса. План без делегирования недопустим.',
            account: task.account, role: 'orchestrator', model: task.model || null,
            variant: task.variant || null, project: task.project, worktree: task.worktree,
            status: 'queued', source: task.source, createdBy: 'supervisor',
            retryOf: task.id, orchestrationRetried: true,
            note: 'автоповтор: оркестратор не делегировал задачу'
          });
          appendLog(task, 'orchestration', 'нет дочерних задач — создан автоповтор ' + retry.id);
          log.warn(`Оркестратор ${task.id} не делегировал работу — автоповтор ${retry.id}`);
        } catch {}
      }
    }
    S.updateTask(task.id, {
      status, exitCode: code, endedAt: Date.now(), error,
      durationMs: Date.now() - entry.startedAt
    });
    S.updateAgent(agent, { status: status === 'error' ? 'error' : 'idle', lastError: error || null }, true);
    appendLog(task, 'finish', `status=${status} code=${code}` + (error ? ' error=' + error : ''));
    emitOutput(task, 'meta', `\n— ${status === 'done' ? 'Готово' : status === 'cancelled' ? 'Отменено' : 'Ошибка'} (код ${code}, ${Math.round((Date.now() - entry.startedAt) / 1000)} с)` + (error ? '\n' + error : ''));
    log.info(`Задача ${task.id} (${agent}) → ${status}` + (error ? ': ' + error : ''));
    quota.refresh(agent, true).catch(() => {});
    S.emit('agent', S.publicAgent(S.agent(agent)));
    try { require('./scheduler').tick(); } catch {}

    // Telegram notifications
    if (status === 'done') {
      telegram.notify('task_done', { account: agent, taskId: task.id, durationMs: Date.now() - entry.startedAt });
    } else if (status === 'error' && !cancelled) {
      telegram.notify('task_error', { account: agent, taskId: task.id, error });
      const t = S.task(task.id);
      if (t && isTransientError(error)) {
        log.info(`Задача ${task.id} упала с временной ошибкой — планирую автоповтор`);
        scheduleRetry(t, t.retryCount || 0);
      }
    }
  });
  return { ok: true, pid: child.pid };
}

function cancel(taskId, reason) {
  const e = running.get(taskId);
  const task = S.task(taskId);
  if (task && task.source === 'orchestrator') {
    try {
      telegram.notify('orchestrator_stopped', {
        account: task.account, taskId: task.id, reason: reason || 'остановлено пользователем'
      });
    } catch {}
  }
  if (!e) {
    if (task && ['queued', 'running'].includes(task.status)) {
      S.updateTask(taskId, { status: 'cancelled', error: 'Отменено до запуска', endedAt: Date.now() });
      S.dequeue(taskId);
      S.emit('agent', S.publicAgent(S.agent(task.account)));
      return { ok: true, queued: true };
    }
    return { ok: false, error: 'Задача не выполняется' };
  }
  e.cancelled = true;
  appendLog(task || { id: taskId }, 'cancel', reason || 'отмена пользователем');
  killTree(e.child.pid);
  return { ok: true, pid: e.child.pid };
}

function killAll() {
  stopping = true;
  for (const [, e] of running) {
    e.cancelled = true;
    try { killTree(e.child.pid); } catch {}
  }
  running.clear();
}

function cancelAll(reason) {
  let stopped = 0;
  for (const [, e] of running) {
    stopped += 1;
    e.cancelled = true;
    try { killTree(e.child.pid); } catch {}
  }
  running.clear();
  for (const t of S.queuedTasks()) {
    if (!['queued', 'running'].includes(t.status)) continue;
    stopped += 1;
    S.updateTask(t.id, { status: 'cancelled', error: reason, endedAt: Date.now() });
  }
  return { ok: true, reason, stopped };
}

function orchestratorChildren(taskId) {
  try { return S.get().tasks.filter(t => t.parentTask === taskId && t.status !== 'cancelled'); }
  catch { return []; }
}

function isRunning(taskId) { return running.has(taskId); }

function activeTasks() {
  const out = {};
  for (const [id, e] of running) out[id] = { pid: e.child.pid, startedAt: e.startedAt };
  return out;
}

function tail(taskId, maxBytes) {
  const file = taskLogFile(taskId);
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, maxBytes || 60000);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, Math.max(0, st.size - len));
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch { return ''; }
}

module.exports = { start, cancel, killAll, cancelAll, isRunning, activeTasks, tail, taskLogFile, detectLimit, killTree, appendLog, isTransientError, isFreeModelRateLimit, retryDelay, retryBaseMs, retryMax, scheduleRetry, restorePendingRetries, rescheduleRetries, stopRequested, clearStop, requestStop, setStopping, isStopping };
