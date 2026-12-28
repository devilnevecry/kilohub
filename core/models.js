'use strict';
const path = require('path');
const { DIRS, AGENT_IDS } = require('./paths');
const { readJson, writeJson, ensureDir } = require('./util');
const auth = require('./auth');
const S = require('./state');
const log = require('./log');

const CACHE_FILE = path.join(DIRS.data, 'models.json');
const TTL = 5 * 60 * 1000;

const ROLES = [
  { id: 'code', name: 'Developer', hint: 'Everyday coding. Particle-1, or best available.' },
  { id: 'reason', name: 'Reasoning', hint: 'Architecture and complex tasks. Reflection Beam / Particle-1.' },
  { id: 'fast', name: 'Fast', hint: 'Small changes. Free-flash or auto.' },
  { id: 'review', name: 'Review', hint: 'Check changes. Beam / Particle-1.' },
  { id: 'free', name: 'Only free', hint: 'First free model with variants.' }
];

const WANT = {
  code: ['particle-ai/particle-1:free', 'particle-ai/particle-1', 'reflection/beam-free', 'kilo-auto/free'],
  reason: ['reflection/beam-1.0-501b-a23b', 'reflection/beam-free', 'particle-ai/particle-1:free', 'particle-ai/particle-1'],
  fast: ['deepseek/deepseek-v4.1-flash-1017', 'kilo-auto/free', 'baidu/ernie-5.5-flash-preview:free', 'inclusionai/ling-3.2-flash:free'],
  review: ['reflection/beam-free', 'reflection/beam-1.0-501b-a23b', 'particle-ai/particle-1:free', 'particle-ai/particle-1'],
  free: []
};

const VARIANT_WANT = { code: 'high', reason: 'max', fast: 'low', review: 'high', free: 'medium' };

function fakeModels() {
  const base = (id, name, opts) => ({
    id, cli: cliId(id), name, description: 'fake model for tests',
    free: !!(opts && opts.free), train: !!(opts && opts.train),
    variants: (opts && opts.variants) || ['low', 'medium', 'high', 'max'],
    context: 128000, maxOutput: 32000,
    pricing: { input: 0, output: 0, cacheRead: 0 }, modality: 'text->text'
  });
  return [
    base('particle-ai/particle-1:free', 'Particle-1 Free', { free: true, train: true }),
    base('particle-ai/particle-1', 'Particle-1', { train: true }),
    base('reflection/beam-free', 'Reflection Beam Free', { free: true, train: true, variants: ['low', 'medium', 'high', 'max'] }),
    base('reflection/beam-1.0-501b-a23b', 'Reflection Beam 1.0', { variants: ['low', 'high', 'max'] }),
    base('kilo-auto/free', 'Auto Free', { free: true, train: true, variants: [] }),
    base('deepseek/deepseek-v4.1-flash-1017', 'DeepSeek Flash', { variants: ['none', 'low', 'high', 'max'] })
  ];
}

let cat = { at: 0, models: [], error: null, source: 'none' };
let inflight = null;

function cliId(id) { return String(id).startsWith('kilo/') ? String(id) : 'kilo/' + id; }

function normalize(m) {
  const variants = Object.keys((m.opencode && m.opencode.variants) || {});
  const price = m.pricing || {};
  return {
    id: m.id,
    cli: cliId(m.id),
    name: m.name || m.id,
    description: (m.description || '').replace(/\s+/g, ' ').slice(0, 320),
    free: !!m.isFree,
    train: !!m.mayTrainOnYourPrompts,
    variants,
    context: m.context_length || (m.top_provider && m.top_provider.context_length) || 0,
    maxOutput: (m.top_provider && m.top_provider.max_completion_tokens) || 0,
    pricing: {
      input: Number(price.prompt) * 1e6 || 0,
      output: Number(price.completion) * 1e6 || 0,
      cacheRead: Number(price.input_cache_read) * 1e6 || 0
    },
    modality: (m.architecture && m.architecture.modality) || ''
  };
}

function pickVariant(model, want) {
  if (!model || !model.variants || !model.variants.length) return null;
  const v = model.variants;
  if (want && v.includes(want)) return want;
  for (const x of ['high', 'max', 'medium', 'low', 'minimal', 'none']) if (v.includes(x)) return x;
  return v[0];
}

function resolvePreset(models, roleId) {
  const role = ROLES.find(r => r.id === roleId) || ROLES[0];
  let model = null;
  if (role.id === 'free') {
    model = models.find(m => m.free && m.variants.length) || models.find(m => m.free) || null;
  } else {
    for (const want of WANT[role.id] || []) {
      model = models.find(m => m.id === want);
      if (model) break;
    }
    if (!model && role.id === 'fast') model = models.find(m => m.free && /flash/i.test(m.id)) || null;
    if (!model) model = models.find(m => m.free && m.variants.length) || models.find(m => m.free) || models[0] || null;
  }
  return {
    role: role.id,
    roleName: role.name,
    hint: role.hint,
    model: model ? model.cli : null,
    modelId: model ? model.id : null,
    name: model ? model.name : null,
    variant: model ? pickVariant(model, VARIANT_WANT[role.id]) : null,
    free: model ? model.free : false,
    train: model ? model.train : false,
    available: !!model
  };
}

function presets(models) {
  return ROLES.map(r => resolvePreset(models, r.id));
}

async function fetchCatalog(force) {
  if (!force && cat.at && Date.now() - cat.at < TTL) return cat;
  if (process.env.NK_FAKE_MODELS === '1' || process.env.NK_FAKE_KILO === '1') {
    cat = { at: Date.now(), models: fakeModels(), error: null, source: 'fake' };
    return cat;
  }
  const cached = readJson(CACHE_FILE, null);
  if (cached && Array.isArray(cached.models) && cached.models.length) {
    cat = { at: cached.at || 0, models: cached.models, error: null, source: 'cache' };
    if (!force && Date.now() - cat.at < TTL) return cat;
  }
  const any = await auth.tokenForAny();
  if (!any) {
    cat = { at: cat.at || 0, models: cat.models || [], error: 'No profile tokens available', source: cat.source || 'none' };
    return cat;
  }
  try {
    const res = await auth.gatewayJson(any.agent, '/api/v1/models', { timeout: 30000 });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    const models = (j.data || []).map(normalize).sort((a, b) => a.id.localeCompare(b.id));
    cat = { at: Date.now(), models, error: null, source: 'gateway', agent: any.agent };
    ensureDir(DIRS.data);
    try { writeJson(CACHE_FILE, { at: cat.at, models }); } catch { /* cache is best effort */ }
    log.info(`Model catalog refreshed: ${models.length} models`);
  } catch (e) {
    cat = {
      at: cat.at || Date.now(),
      models: cat.models || [],
      error: 'Could not refresh catalog: ' + (e && e.message ? e.message : e),
      source: cat.source || 'cache'
    };
    log.warn('Model catalog: ' + cat.error);
  }
  return cat;
}

function view(c) {
  return {
    at: c.at,
    error: c.error,
    source: c.source,
    count: c.models.length,
    freeCount: c.models.filter(m => m.free).length,
    models: c.models,
    presets: presets(c.models)
  };
}

function peek() {
  if (process.env.NK_FAKE_MODELS === '1' || process.env.NK_FAKE_KILO === '1') {
    if (cat.source !== 'fake') cat={at:Date.now(),models:fakeModels(),error:null,source:'fake'};
  } else if (!cat.at) {
    const cached=readJson(CACHE_FILE,null);
    if (cached && Array.isArray(cached.models)) cat={at:cached.at||0,models:cached.models,error:null,source:'cache'};
  }
  return view(cat);
}

async function get(force) {
  if (!inflight) inflight=fetchCatalog(force).finally(()=>{inflight=null;});
  return view(await inflight);
}

function findModel(models, ref) {
  if (!ref) return null;
  const r = String(ref);
  return models.find(m => m.id === r) || models.find(m => m.cli === r) || null;
}

function setModel(accounts, ref, variant) {
  const list = (accounts && accounts.length ? accounts : AGENT_IDS).filter(a => AGENT_IDS.includes(a));
  const m = findModel(cat.models, ref);
  for (const a of list) {
    S.updateAgent(a, { model: ref || null, variant: variant !== undefined ? (variant || null) : (m ? pickVariant(m, 'high') : null) }, true);
  }
  S.saveNow();
  S.emit('agents', list.map(a => S.publicAgent(S.agent(a))));
  log.info(`Model ${ref || '—'} applied: ${list.join(', ')}`);
  return list;
}

function applyPreset(accounts, roleId) {
  const p = resolvePreset(cat.models, roleId);
  if (!p.available) throw new Error('Model catalog is empty');
  const list = setModel(accounts, p.model, p.variant);
  for (const a of list) {
    S.updateAgent(a, { role: p.role }, true);
    const cfg = require('./config');
    try { cfg.syncAgent(a, { models: cat }); } catch (e) { log.warn('config sync ' + a, e.message); }
  }
  S.emit('agents', list.map(a => S.publicAgent(S.agent(a))));
  return { ...p, accounts: list };
}

module.exports = { ROLES, get, peek, presets, resolvePreset, findModel, setModel, applyPreset, pickVariant, cliId };
