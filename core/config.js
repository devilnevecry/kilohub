'use strict';
const fs = require('fs');
const path = require('path');
const { DIRS, AGENT_IDS, profilePaths, ensureProfile } = require('./paths');
const { readJson, writeJson, ensureDir } = require('./util');
const S = require('./state');
const log = require('./log');
const providers = require('./providers');

const CUSTOM_AGENTS = {}; // Kilohub больше не добавляет своих агентов — только нативные Kilo.
const CUSTOM_AGENT_KEYS = ['conductor', 'reviewer', 'tester', 'docs', 'architect', 'fast', 'orchestrator'];

const { execFileSync } = require('child_process');

// Permission patterns are derived from the actual runtime directories: the
// panel may be extracted into any folder, and the
// deny rules must still protect profiles/ and data/.
function normSlash(p) { return String(p).replace(/\\/g, '/'); }
function backSlash(p) { return String(p).replace(/\//g, '\\'); }

function pathVariants(p) {
  const out = new Set();
  const add = (v) => {
    if (!v) return;
    out.add(String(v)); out.add(normSlash(v)); out.add(backSlash(v)); out.add(String(v).toLowerCase());
  };
  add(p);
  try { add(fs.realpathSync.native(p)); } catch { /* path may not exist yet */ }
  // Windows 8.3 short names (DOCUME~1, NEWKIL~1) are accepted as the same path.
  if (process.platform === 'win32') {
    try {
      const short = execFileSync('cmd.exe', ['/d', '/c', 'for %I in ("' + p + '") do @echo %~sI'],
        { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim().split(/\r?\n/).pop().trim();
      if (short && fs.existsSync(short)) add(short);
    } catch { /* 8.3 may be disabled */ }
  }
  return [...out];
}

function buildPermission() {
  const protectedPaths = {};
  const bashDeny = {};
  for (const dir of [DIRS.profiles, DIRS.data]) {
    for (const v of pathVariants(dir)) {
      protectedPaths[v + '/**'] = 'deny';
      protectedPaths[v + '\\**'] = 'deny';
      protectedPaths[v + '*'] = 'deny';
      // Shell commands contain a command before the path: bind the path, not "data".
      bashDeny['*' + normSlash(v) + '/*'] = 'deny';
      bashDeny['*' + backSlash(v) + '\\*'] = 'deny';
      bashDeny['*' + normSlash(v) + '*'] = 'deny';
      bashDeny['*' + backSlash(v) + '*'] = 'deny';
    }
  }
  // Relative traversal from the panel root (Kilo may not canonicalize).
  for (const rel of ['profiles', 'data']) {
    protectedPaths[rel + '/**'] = 'deny';
    protectedPaths[rel + '\\**'] = 'deny';
    protectedPaths['**/../' + rel + '/**'] = 'deny';
    protectedPaths['**\\..\\' + rel + '\\**'] = 'deny';
    bashDeny['*../' + rel + '/**'] = 'deny';
    bashDeny['*..\\' + rel + '\\**'] = 'deny';
  }
  const allowSearch = process.env.NK_ALLOW_SEARCH_TOOLS === '1';
  return {
    read: {
      '*': 'allow',
      ...protectedPaths,
      '**/kilo-hub/accounts/**': 'deny',
      '**/.ssh/**': 'deny',
      '**/.env': 'ask',
      '**/.env.*': 'ask',
      '**/.env.example': 'allow'
    },
    edit: {
      '*': 'allow',
      ...protectedPaths
    },
    write: {
      '*': 'allow',
      ...protectedPaths
    },
    glob: allowSearch ? 'allow' : 'deny',
    grep: allowSearch ? 'allow' : 'deny',
    list: allowSearch ? 'allow' : 'deny',
    external_directory: { '*': 'deny', ...protectedPaths },
    bash: {
      '*': 'allow',
      ...bashDeny,
      '*kilo-hub/accounts*': 'deny',
      '*auth.json*': 'deny',
      '*id_rsa*': 'deny',
      '*id_ed25519*': 'deny'
    }
  };
}

const PERMISSION = buildPermission();

function agentsMd(agent) {
  return `# Kilohub — общие правила (${agent})

Ты работаешь под управлением локального пульта Kilohub. Аккаунт: **${agent}**.
Все профили изолированы: не читай и не изменяй данные других аккаунтов.

## Границы
- Работай только в текущем проекте / worktree. Не выходи за его пределы без явной просьбы.
- НИКОГДА не читай и не выводи: \`profiles/\`, \`data/\`, \`kilo-hub/accounts\`, \`~/.ssh\`, \`.env\`, \`auth.json\`, токены, пароли, PAT.
- Если в файле встретился секрет — не цитируй его, замени на \`***\`.
- Не делай \`git push\`, \`git reset --hard\`, удаление веток и прочие разрушительные операции без явного разрешения.

## Git
- Идентичность профиля уже настроена (\`Kilo ${agent}\`). Не меняй git config.
- В worktree работай в ветке \`agent/${agent}/<task>\`; коммить только по просьбе.
- Перед изменениями проверяй \`git status\`; не смешивай чужие правки со своими.

## Оркестрация
- Ты можешь делегировать работу другим аккаунтам через MCP-инструменты пульта:
  \`hub_list_agents\`, \`hub_quota\`, \`hub_delegate\`, \`hub_wait\`, \`hub_result\`, \`hub_cancel\`.
- Делегируй только когда задача действительно независима; по умолчанию не делегируй самому себе.
- После делегирования дождись результата (\`hub_wait\`) и собери итог. Не дублируй одну задачу в несколько аккаунтов.
- Если инструменты пульта недоступны — выполни задачу сам и сообщи об этом.

## Стиль
- Отвечай кратко и по делу, на языке пользователя.
- В конце задачи: что сделано, какие файлы изменены, как проверено, что осталось.
`;
}

function profileConfigPath(agent) { return profilePaths(agent).kiloConfig; }

function currentPort() {
  const info = readJson(path.join(DIRS.data, 'server.json'), null);
  if (info && info.port) return Number(info.port);
  return Number((S.get().settings || {}).port) || 4577;
}

function defaultModel(models) {
  try {
    const m = require('./models');
    const p = m.resolvePreset((models && models.models) || [], 'code');
    return p.available ? { model: p.model, variant: p.variant, small: (m.resolvePreset(models.models, 'fast') || {}).model || null } : null;
  } catch { return null; }
}

function buildConfig(agent, opts) {
  const p = ensureProfile(agent);
  const existing = readJson(profileConfigPath(agent), {});
  const a = S.agent(agent);
  const models = opts && opts.models;
  const def = defaultModel(models);
  
  // Resolve provider model for this account. NOTE: Kilo CLI validates its own
  // `provider` field with a strict ProviderConfig schema and rejects the
  // flat {type, apiKey, baseUrl, model} shape we used to emit here. We keep
  // provider bindings in Kilohub's own store and do NOT inject this field.
  const providerConfig = providers.getProviderConfigForAccount(agent);
  const mcp = require('./mcp').configFor(agent);
  const cfg = {
    ...existing,
    $schema: existing.$schema || 'https://kilo.ai/config.json',
    model: a.model || existing.model || (def && def.model) || (providerConfig && providerConfig.model) || undefined,
    small_model: existing.small_model || (def && def.small) || undefined,
    autoupdate: false,
    share: 'disabled',
    instructions: [path.join(p.kiloConfigDir, 'AGENTS.md')],
    agent: (() => {
      const out = { ...(existing.agent || {}) };
      for (const k of CUSTOM_AGENT_KEYS) delete out[k];
      return out;
    })(),
    permission: PERMISSION,
    mcp
  };
  // Убираем собственные агенты Kilohub (conductor/reviewer/tester/docs/architect/fast/
  // orchestrator) — остаются только нативные агенты Kilo.
  for (const k of CUSTOM_AGENT_KEYS) delete cfg.agent[k];
  if (!cfg.model) delete cfg.model;
  if (!cfg.small_model) delete cfg.small_model;
  // Remove a previously injected invalid provider section if present.
  delete cfg.provider;
  // This CLI is OpenCode V1: V2 `permissions` are rejected, drop stale ones.
  delete cfg.permissions;
  return cfg;
}

function writeAgentsMd(agent) {
  const p = ensureProfile(agent);
  ensureDir(p.kiloConfigDir);
  const file = path.join(p.kiloConfigDir, 'AGENTS.md');
  fs.writeFileSync(file, agentsMd(agent), 'utf8');
  return file;
}

function syncAgent(agent, opts) {
  const p = ensureProfile(agent);
  writeAgentsMd(agent);
  const cfg = buildConfig(agent, opts || {});
  writeJson(profileConfigPath(agent), cfg);
  return { agent, config: profileConfigPath(agent), agentsMd: path.join(p.kiloConfigDir, 'AGENTS.md') };
}

function syncAll(opts) {
  const out = [];
  for (const a of AGENT_IDS) {
    try { out.push(syncAgent(a, opts)); }
    catch (e) { log.error('sync ' + a + ': ' + e.message); out.push({ agent: a, error: e.message }); }
  }
  log.info('Конфиги и AGENTS.md синхронизированы: ' + AGENT_IDS.join(', '));
  return out;
}

function readConfig(agent) { return readJson(profileConfigPath(agent), {}); }

module.exports = {
  CUSTOM_AGENTS, PERMISSION, agentsMd, buildConfig, writeAgentsMd, syncAgent, syncAll, readConfig,
  profileConfigPath, currentPort
};
