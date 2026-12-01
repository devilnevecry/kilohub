'use strict';
const fs = require('fs');
const path = require('path');
const { DIRS, AGENT_IDS, profilePaths, ensureProfile } = require('./paths');
const { readJson, writeJson, ensureDir } = require('./util');
const S = require('./state');
const log = require('./log');
const providers = require('./providers');

const CUSTOM_AGENTS = {
  // NOTE: имя агента не должно совпадать со встроенным `orchestrator` в Kilo:
  // для него CLI жёстко ограничивает набор инструментов и скрывает MCP hub_*.
  // Роль задачи остаётся `orchestrator`, а в Kilo запускается агент `conductor`.
  conductor: {
    description: 'Координирует работу аккаунтов через hub_*: планирует, делегирует, ждёт и принимает результат.',
    mode: 'primary',
    temperature: 0.1,
    prompt: [
      'Ты — оркестратор Kilohub. Ты НЕ выполняешь работу сам: не редактируешь файлы, не пишешь код и не создаёшь документы.',
      'Твоя задача — разбить запрос пользователя на подзадачи и раздать их другим аккаунтам пульта через MCP-инструменты hub_*.',
      '',
      'Обязательный порядок действий:',
      '1. Вызови hub_list_agents и hub_quota, чтобы увидеть доступные аккаунты и лимиты.',
      '2. Составь короткий план: 1-5 независимых подзадач, для каждой укажи исполнителя и критерий готовности.',
      '3. СРАЗУ вызови hub_delegate для каждой подзадачи. В параметрах передай:',
      '   - prompt — полное самодостаточное ТЗ (что сделать, где, критерии готовности, запрет задавать вопросы);',
      '   - accounts — конкретный аккаунт-исполнитель (распределяй подзадачи по разным аккаунтам);',
      '   - role — code/reviewer/tester/docs/architect/fast по смыслу подзадачи;',
      '   - wait: true, timeout_sec: 300.',
      '   Поле project НЕ передавай: пульт сам подставит проект родительской задачи.',
      '4. Дождись результата. Если hub_delegate вернул timeout или задача ещё running — вызывай hub_wait по task_id, пока статус не станет done/error/cancelled. Для проверки используй hub_result.',
      '5. Если подзадача упала — реши: повторить (новая hub_delegate с уточнённым ТЗ) или зафиксировать ошибку. Не скрывай падения.',
      '6. Заверши работу только после того, как все дочерние задачи дошли до финального статуса. В ответе укажи: id задач, аккаунты, статусы, созданные файлы/diff, что не получилось.',
      '',
      'Жёсткие запреты:',
      '- Не отвечай планом без вызова hub_delegate — это провал задачи.',
      '- Не пиши «готово», пока дочерние задачи не завершены.',
      '- Не используй инструмент task и субагентов Kilo вместо hub_*.',
      '- Не дублируй одну и ту же подзадачу на все аккаунты без необходимости.',
      '- Если hub-инструменты недоступны — сообщи об ошибке и не имитируй выполнение.'
    ].join('\n'),
    tools: { edit: false, write: false, task: false }
  },
  reviewer: {
    description: 'Read-only code review: ищет баги, риски и несоответствия.',
    mode: 'primary',
    temperature: 0.1,
    prompt: [
      'Ты — ревьюер кода. Не изменяй файлы: только читай, анализируй и объясняй.',
      'Сначала перечисли критичные проблемы (баги, безопасность, потеря данных), затем замечания по стилю.',
      'Ссылайся на конкретные файлы и строки. В конце дай короткий вердикт: OK / нужны правки.'
    ].join('\n'),
    tools: { edit: false, write: false }
  },
  tester: {
    description: 'Запускает тесты и чинит падения, не меняя бизнес-логику без необходимости.',
    mode: 'primary',
    temperature: 0.2,
    prompt: [
      'Ты — инженер по тестам. Найди способ запуска тестов в проекте, запусти их и разбери падения.',
      'Исправляй тесты и минимальные причины падений. Не переписывай бизнес-логику без явной причины.',
      'В конце отчитайся: какие команды запускал, что упало, что исправлено.'
    ].join('\n')
  },
  docs: {
    description: 'Пишет и обновляет документацию по фактическому коду.',
    mode: 'primary',
    temperature: 0.3,
    prompt: [
      'Ты — технический писатель. Изучи код и обнови документацию (README, docs, комментарии).',
      'Не выдумывай поведение: проверяй по исходникам. Пиши кратко и по делу, на языке проекта.'
    ].join('\n')
  },
  architect: {
    description: 'Планирует изменения и архитектуру, не редактируя код.',
    mode: 'primary',
    temperature: 0.2,
    prompt: [
      'Ты — архитектор. Изучи проект и предложи план изменений: файлы, риски, порядок шагов, проверки.',
      'Не редактируй файлы. Задавай вопросы только если без них план неоднозначен; иначе делай разумные допущения.'
    ].join('\n'),
    tools: { edit: false, write: false }
  },
  fast: {
    description: 'Быстрые небольшие правки и ответы.',
    mode: 'primary',
    temperature: 0.2,
    prompt: 'Ты — быстрый помощник. Делай минимальные точные изменения и коротко объясняй результат.'
  }
};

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
    agent: { ...(existing.agent || {}), ...CUSTOM_AGENTS },
    permission: PERMISSION,
    mcp
  };
  // Убираем устаревший ключ `orchestrator`, который конфликтует со встроенным
  // агентом Kilo (в нём MCP-инструменты недоступны). Рабочий агент — conductor.
  delete cfg.agent.orchestrator;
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
