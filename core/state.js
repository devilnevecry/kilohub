'use strict';
const path = require('path');
const { EventEmitter } = require('events');
const { DIRS, HOME_DIR, AGENT_IDS, ensureDirs, ensureProfile } = require('./paths');
const { readJson, writeJson, ensureDir } = require('./util');
const { repairStatePaths } = require('./kilo-db');

const bus = new EventEmitter();
bus.setMaxListeners(100);

const STATE_FILE = path.join(DIRS.data, 'state.json');

function defaultAgent(aid) {
  const project = path.join(DIRS.projects, aid);
  ensureDir(project);
  return {
    id: aid,
    role: 'code',
    model: null,
    variant: null,
    project,
    worktree: true,
    status: 'idle',
    lastError: null,
    lastTaskId: null,
    quota: {
      limit: 200,
      resetHour: 0,
      offset: 0,
      calibration: null,
      limitedUntil: null,
      warnings: {},
      lastUsed: 0,
      lastCountAt: null
    },
    mcp: ['hub'],
    mcpVerify: null
  };
}

function defaults() {
  const agents = {};
  for (const a of AGENT_IDS) agents[a] = defaultAgent(a);
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    settings: {
      port: Number(process.env.NK_PORT || 4577),
      theme: 'dark',
      limit: 200,
      resetHour: 0,
      taskTimeoutMin: 45,
      autoWorktree: true,
      mcpVerifyTimeoutSec: 120,
      uiScale: 1,
      delegateMaxDepth: 2,
      delegateMaxCount: 5
    },
    agents,
    tasks: [],
    queue: [],
    seq: 0
  };
}

let state = null;
let saveTimer = null;

function mergeAgent(base, saved) {
  if (!saved || typeof saved !== 'object') return base;
  return {
    ...base,
    ...saved,
    quota: { ...base.quota, ...(saved.quota || {}) },
    mcp: Array.isArray(saved.mcp) ? saved.mcp : base.mcp
  };
}

function load() {
  ensureDirs();
  for (const a of AGENT_IDS) ensureProfile(a);
  const raw = readJson(STATE_FILE, null);
  const d = defaults();
  if (!raw || typeof raw !== 'object') {
    state = d;
  } else {
    state = {
      ...d,
      ...raw,
      settings: { ...d.settings, ...(raw.settings || {}) },
      agents: {},
      tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
      queue: Array.isArray(raw.queue) ? raw.queue : []
    };
    for (const a of AGENT_IDS) state.agents[a] = mergeAgent(d.agents[a], raw.agents && raw.agents[a]);
  }
  // never trust a persisted "working" status without a live process
  for (const a of AGENT_IDS) {
    if (state.agents[a].status === 'working') state.agents[a].status = 'idle';
  }
  // a task cannot still be running after a restart: mark it interrupted
  for (const t of state.tasks) {
    if (t.status === 'running') {
      t.status = 'error';
      t.error = 'Interrupted by dashboard restart';
      t.endedAt = t.endedAt || Date.now();
    }
  }
  state.tasks = retainTasks(state.tasks.filter(t => t && t.id));
  state.seq = Math.max(Number(state.seq)||0,...state.tasks.map(t=>Number(/^t-(\d+)$/.exec(t.id)?.[1])||0));
  const queued = new Set(state.tasks.filter(t => t.status === 'queued').map(t => t.id));
  // Recover a task if the process crashed after dequeue but before spawn.
  state.queue = [...new Set([...state.queue.filter(tid => queued.has(tid)), ...queued])];
  // Profiles/data copied from another OS keep old absolute project paths.
  if (repairStatePaths(state, { agents: AGENT_IDS, root: HOME_DIR })) saveNow();
  return state;
}

function get() { if (!state) load(); return state; }

function saveNow() {
  if (!state) return;
  try { writeJson(STATE_FILE, state); }
  catch (e) { try { require('./log').error('state save failed', e.message); } catch {} }
}

function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 60);
}

function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  saveNow();
}

function emit(type, data) { bus.emit('event', { type, data, at: Date.now() }); }

function agent(aid) { return get().agents[aid]; }

function updateAgent(aid, patch, silent) {
  const a = agent(aid);
  if (!a) return null;
  Object.assign(a, patch || {});
  save();
  if (!silent) emit('agent', publicAgent(a));
  return a;
}

function publicAgent(a) {
  return {
    id: a.id, name: a.name || '', role: a.role, model: a.model, variant: a.variant, project: a.project,
    worktree: a.worktree, status: a.status, lastError: a.lastError, lastTaskId: a.lastTaskId,
    mcp: a.mcp, mcpVerify: a.mcpVerify,
    quota: { ...a.quota }
  };
}

function retainTasks(tasks) {
  const byId = new Map(tasks.map(t=>[t.id,t]));
  const retained = new Set(tasks.filter(t => ['queued', 'running', 'retrying'].includes(t.status) || t.retryAt).map(t=>t.id));
  for (const id of [...retained]) {
    let parent = byId.get(id)?.parentTask;
    while (parent && !retained.has(parent) && byId.has(parent)) {
      retained.add(parent); parent = byId.get(parent).parentTask;
    }
  }
  const live = tasks.filter(t=>retained.has(t.id));
  const finished = tasks.filter(t => !retained.has(t.id)).slice(-400);
  return [...live, ...finished].sort((a, b) => a.createdAt - b.createdAt);
}

function addTask(task) {
  const s = get();
  s.seq = (s.seq || 0) + 1;
  task.id = task.id || 't-' + String(s.seq).padStart(4, '0');
  task.createdAt = task.createdAt || Date.now();
  task.status = task.status || 'queued';
  task.retryCount = task.retryCount || 0;
  task.checkpointStep = task.checkpointStep || 0;
  task.checkpointData = task.checkpointData || null;
  s.tasks.push(task);
  s.tasks = retainTasks(s.tasks);
  if (task.status === 'queued') s.queue.push(task.id);
  save();
  emit('task', task);
  return task;
}

function task(tid) { return get().tasks.find(t => t.id === tid); }

function updateTask(tid, patch) {
  const t = task(tid);
  if (!t) return null;
  Object.assign(t, patch || {});
  save();
  emit('task', t);
  return t;
}

function enqueue(tid) {
  const s = get();
  if (!s.queue.includes(tid)) s.queue.push(tid);
  save();
  emit('queue', s.queue.slice());
}

function dequeue(tid) {
  const s = get();
  s.queue = s.queue.filter(x => x !== tid);
  save();
  emit('queue', s.queue.slice());
}

function queuedTasks() {
  const s = get();
  return s.queue.map(id => task(id)).filter(t => t && t.status === 'queued');
}

function tasks() { return get().tasks.slice().sort((a, b) => b.createdAt - a.createdAt); }

function snapshot() {
  const s = get();
  return {
    settings: s.settings,
    agents: AGENT_IDS.map(a => s.agents[a] ? publicAgent(s.agents[a]) : null).filter(Boolean),
    tasks: tasks().slice(0, 120),
    queue: s.queue.slice(),
    serverTime: Date.now()
  };
}

module.exports = {
  bus, load, get, save, saveNow, flush, emit, agent, updateAgent, publicAgent,
  addTask, task, updateTask, enqueue, dequeue, queuedTasks, tasks, snapshot, retainTasks
};
