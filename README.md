# Kilohub — локальный пульт для аккаунтов Kilo CLI

**Kilohub** — веб-пульт на `127.0.0.1` для любого количества (N) изолированных аккаунтов
Kilo CLI. Запускает задачи и TUI, оркестрирует аккаунты через MCP, ведёт квоты и каталог
моделей, управляет git-worktree — в одном окне. Без внешних npm-зависимостей, только
Node.js 22+.

Клонируй репозиторий, запусти установщик — и получаешь готовый пульт под нужное число
аккаунтов.

## Кратко о проекте

Kilohub подключается к уже установленному **Kilo CLI** (`@kilocode/cli`) и превращает его в
панель управления несколькими независимыми аккаунтами: задачи, делегирование, квоты,
модели, MCP и git идут через один сервер, а каждый аккаунт остаётся изолированным
(свой `XDG_CONFIG/DATA/STATE/CACHE_HOME`, своя git-идентичность, свой `kilo.db`).

Количество аккаунтов задаётся установщиком (1..9): `kilo` выбирает аккаунт, `kilo1..kiloN`
запускают нужный сразу.

## Схема работы

```mermaid
flowchart TD
    UI["Браузер · http://127.0.0.1:&lt;port&gt;"] --> SRV["Kilohub server · core/server.js<br/>REST + SSE API · X-NK-Token · Host/Origin · /api/health"]
    SRV --> RUN["Runner · core/runner.js<br/>spawn Kilo CLI по аккаунтам · retries · checkpoints"]
    RUN --> CLI["Kilo CLI аккаунт N — kilo / kiloN<br/>изолированный профиль: kilo.db · kilo.json · auth.json"]
    CLI -->|"task events"| SRV
    CLI --> PROF["profiles/&lt;account&gt;/"]
```

Поток: браузер → Kilohub server → per-account Kilo CLI (runner/TUI/MCP) → изолированные
профили в `profiles/<account>/`.

## Установка

- **Windows:** двойной клик по `install.bat` (→ `platform/windows/install.bat`).
- **macOS:** двойной клик по `install.command` (или `./install.sh` → `platform/macos/install.sh`).
- **Linux:** `./install.sh` (→ `platform/linux/install.sh`).
- **Любая ОС:** `node bin/install.js -n 3 -y` (или `npm run setup` из корня папки проекта).

Установщик:

1. проверяет Node.js 22+ и Kilo CLI; если Kilo нет — объясняет и предлагает поставить
   `npm i -g @kilocode/cli` прямо сейчас;
2. спрашивает, сколько аккаунтов нужно (1..9);
3. создаёт изолированные `profiles/accountN`, проекты `projects/accountN`, конфиги Kilo
   и `AGENTS.md`, git-идентичность;
4. добавляет команды `kilo`, `kilo1..kiloN` в PATH;
5. переносит устаревшие пути профилей, если папку скопировали с другой ОС.

Повторный запуск безопасен: существующие профили, вход и история сессий сохраняются,
недостающие аккаунты добавляются.

## Быстрый старт

- **Windows:** двойной клик по `platform/windows/launch.vbs` (без консоли) или `start.bat` (с консолью).
- **macOS:** двойной клик по `platform/macos/launch.command`.
- **Linux:** `./platform/linux/launch.sh` или `npm run launch`.
- **Любая ОС с Node.js 22+:** `npm run launch` (из корня папки проекта).

`bin/launch.js` — единая точка входа: если пульт уже запущен, откроется он же;
иначе сервер стартует в фоне, дожидается `/api/health`, и браузер открывается **на фактическом
порту** (при занятом 4577 берётся следующий свободный). Остановка — кнопка «Остановить пульт»,
`Ctrl+C` или `node bin/nk.js stop`.

## Что умеет

- **N аккаунтов (1..9).** Количество задаётся установщиком. У каждого свой
  `XDG_CONFIG/DATA/STATE/CACHE_HOME` и git-идентичность внутри `profiles/`.
- **Авторизация.** Один минимальный запрос инференса (`max_tokens=1`); статусы «вход ok»,
  «нужен вход», «не удалось проверить». Кнопка «Войти» открывает `kilo auth login` в
  изолированном профиле; после входа пульт подхватывает новый токен.
- **Задачи.** Режим A — задача уходит выбранным аккаунтам. Режим B — агент `conductor`
  (роль `orchestrator`) получает задачу и делегирует подзадачи через `hub_*` инструменты MCP.
- **Квоты.** Счётчик = сообщения с токенами в `kilo.db` (read-only) + live `step_finish`;
  окно 24 ч, предупреждения 80/95/100 %, автоперенос очереди.
- **Модели.** Живой каталог ai-gateway: free/paid, `may train`, reasoning.
- **MCP.** Реестр `hub` (всегда), `filesystem`, `git`, `fetch`, `playwright` + свои;
  применение к одному/всем профилям, проверка через `tools/list` и `kilo mcp list`.
- **Git.** Каждая задача в worktree с веткой `agent/<account>/<task>`; diffstat, merge/rebase/discard.
- **Интерфейс.** Apple/Liquid Glass: тёмная/светлая тема, стеклянные панели, ASCII-фон,
  доступность, русский язык, SSE-обновления.

## Интерфейс

| Тёмная тема | Светлая тема |
|---|---|
| ![Панель Kilohub, тёмная тема](docs/qa/after/after-dark-1440.png) | ![Панель Kilohub, светлая тема](docs/qa/after/after-light-1440.png) |

Скриншоты из QA-прогона (`docs/qa/after/`); актуальный набор визуальных
проверок — Playwright-сьюты `tests/block*.spec.js` и `ui-checks.spec.js`.

## Запуск аккаунтов (режим CLI, без хаба)

`nk run --accounts <all|N|1,2,3|account2,account4>` — прямой запуск Kilo CLI по выбранным
аккаунтам без оркестратора и хаба.

`kilo1.bat` … `kiloN.bat` (Windows, канонические — в `platform/windows/`) и `kilo1.sh` … `kiloN.sh`
(Linux/macOS — в `platform/macos/` и `platform/linux/`) запускают Kilo CLI в **текущем каталоге**
с профилем соответствующего аккаунта — сервер Kilohub не нужен.

## Безопасность

- Сервер слушает только `127.0.0.1`, API требует `X-NK-Token`, проверяются Host и Origin.
- **Защита мягкая (best-effort):** Kilohub задаёт Kilo CLI правила `permission`, но не изолирует
  процесс агента на уровне ОС. Bash с `workdir` внутри проекта может обойти path-правила.
- Токены аккаунтов хранятся в `profiles/<n>/data/kilo/auth.json`; задачи с `cwd` внутри
  `profiles/` или `data/` отклоняются.

## Известные ограничения и статус проверки

- **Изоляция best-effort:** Kilohub задаёт правила `permission` Kilo CLI, но не
  изолирует процесс агента на уровне ОС; токены аккаунтов доступны процессу
  агента. Для недоверенных задач нужны отдельный пользователь ОС, контейнер или VM.
- **Telegram-уведомления экспериментальны:** проверены на тестовом стенде
  (`core/telegram.js`, моки Bot API в тестах), на реальном боте не верифицированы.
- **Платформы:** основная ручная проверка — Windows; macOS/Linux покрыты
  CI-матрицей (`.github/workflows/ci.yml`) и код-ревью, ручной проход на macOS
  в релизе 1.1.0 не выполнялся.
- Провайдеры аккаунтов выключены по умолчанию (`NK_ENABLE_PROVIDERS=1` для dev);
  поиск `grep`/`glob`/`list` включается только через `NK_ALLOW_SEARCH_TOOLS=1`.

## Тесты

```bat
npm test
```

`tests/run-tests.js` поднимает сервер на тестовом HOME с fake-kilo и проверяет API, конфиги,
модели, MCP, квоты, worktree/merge/rebase/discard, отмену, 429, делегирование, SSE, рестарт,
статусы входа, генерацию скрипта `kilo auth login`. Сеть и реальные профили не затрагиваются.

## Структура

```
Kilohub/            корень проекта (это репозиторий)
├── install.bat    Windows: двойной клик → platform/windows/install.bat
├── install.command  macOS: двойной клик → platform/macos/install.sh
├── install.sh      Linux: ./install.sh → platform/linux/install.sh
├── platform/       ОС-оболочки: windows/, macos/, linux/, activate.ps1/sh
├── bin/            CLI: install.js, install-cli.js, kilo.js, nk.js, setup.js, launch.js
├── core/           сервер, runner, state, quotas, models, MCP, git, telegram, terminal
├── mcp/            hub-mcp.js — stdio MCP для делегирования между аккаунтами
├── web/            панель (HTML/CSS/JS) + дизайн-токены, ASCII canvas
├── tests/          интеграционные тесты на fake-kilo
├── scripts/        check-release.js
├── package.json    npm-скрипты (start, launch, setup, stop, install:cli, check:release, test, lint)
└── data/, profiles/, projects/, worktrees/   runtime-данные (в .gitignore)
```
