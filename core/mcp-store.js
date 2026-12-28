'use strict';
const path = require('path');
const { DIRS, AGENT_IDS } = require('./paths');
const { readJson, writeJson, ensureDir } = require('./util');
const mcp = require('./mcp');
const log = require('./log');

const REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1/servers';
const CACHE_FILE = path.join(DIRS.data, 'mcp-store-cache.json');
const CACHE_TTL = 60 * 60 * 1000; // 1 hour

// Curated extras (Kilo plugins) — installed via `kilo plugin <module>`.
const EXTRAS = []; // Do not advertise unverified extension packages.

// Curated featured MCPs (canonical packages). Merged into the catalog so the
// most common servers resolve by a stable short id even when the upstream
// registry renames or drops them.
const FEATURED = [
  {
    id: 'context7',
    registryId: 'io.github.upstash/context7',
    name: 'Context7',
    description: 'Current documentation and code samples for libraries and frameworks (Upstash).',
    version: '4.9.20',
    kind: 'npm',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp@4.9.20'],
    url: null,
    requires: ['node'],
    status: 'active',
    publishedAt: null
  },
  {
    id: 'github',
    registryId: 'io.github.github/github-mcp-server',
    name: 'GitHub',
    description: 'Official GitHub remote MCP. Requires authorization; configure a PAT with minimal scopes or OAuth in Kilo.',
    version: 'remote',
    kind: 'remote',
    command: null,
    args: [],
    url: 'https://api.githubcopilot.com/mcp/',
    requires: [],
    status: 'active',
    publishedAt: null
  },
  {
    id: 'playwright',
    registryId: 'io.github.microsoft/playwright-mcp',
    name: 'Playwright',
    description: 'Browser automation and screenshots via Playwright (official MCP).',
    version: 'latest',
    kind: 'npm',
    command: 'npx',
    args: ['-y', '@playwright/mcp@0.0.88'],
    url: null,
    requires: ['node'],
    status: 'active',
    publishedAt: null
  }
];

function cacheRead() {
  try {
    const c = readJson(CACHE_FILE, null);
    if (c && c.fetchedAt && Array.isArray(c.items)) return c;
  } catch {}
  return null;
}

function cacheWrite(items) {
  try {
    ensureDir(DIRS.data);
    writeJson(CACHE_FILE, { fetchedAt: Date.now(), items });
  } catch (e) { log.warn('mcp-store cache write: ' + e.message); }
}

async function fetchPage(search, cursor, limit) {
  const params = new URLSearchParams();
  if (search) params.set('search', search);
  if (cursor) params.set('cursor', cursor);
  params.set('limit', String(limit || 100));
  const url = REGISTRY_URL + '?' + params.toString();
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error('registry HTTP ' + res.status);
  return res.json();
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'mcp';
}

function lastSegment(name) {
  const parts = String(name || '').split('/');
  return parts[parts.length - 1] || name;
}

function normalize(entry) {
  const s = (entry && entry.server) || entry || {};
  const meta = (entry && entry._meta && entry._meta['io.modelcontextprotocol.registry/official']) || {};
  const packages = Array.isArray(s.packages) ? s.packages : [];
  const remotes = Array.isArray(s.remotes) ? s.remotes : [];
  let kind = 'remote';
  let command = null;
  let args = [];
  let url = null;
  let requires = [];
  let setupRequired = false;
  if (packages.length) {
    const p = packages[0];
    const rt = p.registryType;
    const id = p.identifier;
    const hint = p.runtimeHint;
    if (rt === 'npm') {
      command = 'npx';
      args = ['-y', p.version ? id + '@' + p.version : id];
      kind = 'npm';
      requires = ['node'];
    } else if (rt === 'pypi') {
      command = hint === 'uvx' ? 'uvx' : 'uvx';
      args = [p.version ? id + '==' + p.version : id];
      kind = 'pypi';
      requires = ['uv'];
    } else if (rt === 'oci') {
      command = 'docker';
      args = ['run', '-i', '--rm', id];
      kind = 'oci';
      requires = ['docker'];
    } else {
      kind = 'package';
      command = id;
      args = [];
    }
    if (Array.isArray(p.packageArguments)) {
      for (const a of p.packageArguments) {
        if (!a || typeof a !== 'object') continue;
        const value = a.value ?? a.default;
        if (a.isRequired && (value === undefined || a.isSecret)) setupRequired = true;
        // Only manifest-provided non-secret literal defaults are usable.
        if (value === undefined || a.isSecret || String(value).includes('{')) continue;
        if (a.type === 'named' && a.name) args.push(a.name, String(value));
        else if (a.type === 'positional') args.push(String(value));
      }
    }
    if ((p.environmentVariables || []).some(a => a && a.isRequired)) setupRequired = true;
  } else if (remotes.length) {
    const r = remotes.find(x => x.type === 'streamable-http') || remotes[0];
    url = r && r.url;
    setupRequired = (r && r.headers || []).some(h => h && h.isRequired) || String(url).includes('{');
    kind = 'remote';
  }
  const seg = lastSegment(s.name);
  return {
    id: slug(seg),
    registryId: s.name,
    name: s.title || seg,
    description: s.description || '',
    version: s.version || '',
    website: s.websiteUrl || null,
    kind,
    command,
    args,
    url,
    requires,
    setupRequired,
    status: meta.status || 'active',
    publishedAt: meta.publishedAt || null
  };
}

async function fetchCatalog({ search, limit, refresh, sort } = {}) {
  const cached = cacheRead();
  limit=Math.max(1,Math.min(100,Number(limit)||100));
  if (process.env.NK_FAKE_KILO==='1'||process.env.NK_FAKE_MODELS==='1') {
    const items=sortItems(filterItems(FEATURED,search),sort||'name');
    return {items,cached:false,fetchedAt:Date.now(),total:items.length,warning:'Simulation: registry requests disabled'};
  }
  let warning=null;
  const useCache = !refresh && !search && cached && (Date.now() - cached.fetchedAt < CACHE_TTL);
  let items;
  let fetchedAt = Date.now();
  let cachedFlag = false;
  if (useCache) {
    items = cached.items;
    fetchedAt = cached.fetchedAt;
    cachedFlag = true;
  } else {
    items = [];
    const seen = new Set();
    let cursor = null;
    const maxPages = search ? 2 : 4;
    for (let i = 0; i < maxPages; i++) {
      let data;
      try { data = await fetchPage(search, cursor, limit || 100); }
      catch (e) { warning='Live registry unavailable: '+e.message; if (!items.length && cached) items=cached.items; break; }
      for (const e of (data.servers || [])) {
        const n = normalize(e);
        const key = n.registryId + '|' + n.version;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(n);
      }
      cursor = data.metadata && data.metadata.nextCursor;
      if (!cursor) break;
    }
    // dedupe by id keeping newest version
    const byId = new Map();
    for (const it of items) {
      const prev = byId.get(it.id);
      if (!prev || (it.publishedAt || '') > (prev.publishedAt || '')) byId.set(it.id, it);
    }
    items = Array.from(byId.values());
    // merge curated featured (dedupe by id, featured first)
    const _featIds = new Set(FEATURED.map(f => f.id));
    items = FEATURED.concat(items.filter(it => !_featIds.has(it.id)));
    if (!search && !warning) { cacheWrite(items); }
  }
  if (useCache) {
    const _featIds2 = new Set(FEATURED.map(f => f.id));
    items = FEATURED.concat((items || []).filter(it => !_featIds2.has(it.id)));
  }
  // filter by search client-side too (registry search is fuzzy)
  if (search) items = items.filter(x => (x.name + ' ' + x.description + ' ' + x.registryId).toLowerCase().includes(String(search).toLowerCase()));
  items = sortItems(items, sort || 'name');
  return { items, cached: cachedFlag, fetchedAt, total: items.length, warning };
}

function sortItems(items, sort) {
  const arr = items.slice();
  switch (sort) {
    case 'newest': arr.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || '')); break;
    case 'type': arr.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)); break;
    case 'name': default: arr.sort((a, b) => a.name.localeCompare(b.name)); break;
  }
  return arr;
}

function filterItems(items, search) { return search ? items.filter(x => (x.name + ' ' + x.description + ' ' + x.registryId).toLowerCase().includes(String(search).toLowerCase())) : items; }

function uniqueId(base, existing) {
  let id = base;
  let n = 2;
  while (existing.has(id)) { id = base + '-' + n; n++; }
  return id;
}

async function install(server, accounts) {
  const list = (accounts && accounts.length ? accounts : AGENT_IDS).filter(a => AGENT_IDS.includes(a));
  if (!list.length) throw new Error('Select at least one account');
  if (server.setupRequired) throw new Error('This registry entry requires manual configuration. Add it as a custom server with the required arguments or credentials.');
  const builtinIds = new Set((mcp.DEFAULTS || []).map(d => d.id));
  // If the server matches a built-in MCP, just ensure it is applied (no duplicate custom entry).
  if (builtinIds.has(server.id)) {
    for (const a of list) mcp.setForAgent(a, [...mcp.selectedFor(a), server.id]);
    return { ok: true, entry: { id: server.id, name: server.name || server.id, accounts: list }, accounts: list };
  }
  const existing = new Set([...builtinIds, ...list.flatMap(a => mcp.all(a).map(e => e.id))]);
  let id = uniqueId(server.id, existing);
  const entry = {
    id,
    name: server.name || id,
    description: server.description || '',
    type: server.kind === 'remote' ? 'remote' : 'local',
    command: server.kind === 'remote' ? undefined : [server.command].concat(server.args || []),
    url: server.kind === 'remote' ? server.url : undefined,
    environment: {},
    requires: server.requires || [],
    custom: true
  };
  const added = [];
  for (const a of list) {
    try {
      mcp.addCustom(entry, [a]);
      added.push(a);
    } catch (e) {
      log.warn('mcp-store install ' + id + ' -> ' + a + ': ' + e.message);
    }
  }
  if (added.length) {
    for (const a of added) mcp.setForAgent(a, [...mcp.selectedFor(a), id]);
  }
  return { ok: added.length > 0, entry: { ...entry, accounts: added }, accounts: added };
}

function extras() { return EXTRAS.slice(); }

module.exports = { fetchCatalog, sortItems, filterItems, install, extras, CACHE_FILE, REGISTRY_URL };
