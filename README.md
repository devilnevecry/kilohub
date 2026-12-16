# Kilohub

**Локальный пульт управления несколькими аккаунтами [Kilo CLI](https://kilo.ai)** —
задачи, оркестрация через MCP, квоты, каталог моделей и git-worktree в одном окне,
каждый аккаунт — в полностью изолированном профиле.

[![Node.js ≥ 22](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)](package.json)
![Platforms](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-lightgrey)

Kilohub слушает только `127.0.0.1`, не требует внешних npm-зависимостей в рантайме
(только Node.js 22+) и не хранит ваши токены сам: авторизацию, refresh и сессии
по-прежнему принадлежат Kilo CLI, Kilohub лишь изолирует профили и управляет ими.

## Содержание

- [Возможности](#возможности)
- [Быстрый старт](#быстрый-старт)
- [Как это устроено](#как-это-устроено)
- [Аккаунты и профили](#аккаунты-и-профили)
- [CLI-справочник](#cli-справочник)
- [Конфигурация](#конфигурация)
- [Безопасность](#безопасность)
- [Разработка](#разработка)
- [Решение проблем](#решение-проблем)
- [Вклад и лицензия](#вклад-и-лицензия)

## Возможности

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

| Область | Что умеет |
| --- | --- |
| **Аккаунты** | 1–9 изолированных профилей Kilo CLI (`XDG_CONFIG/DATA/STATE/CACHE_HOME`, своя git-идентичность, свой `kilo.db`). Удаление профиля из панели или CLI с автоматической перенумерацией. |
| **Задачи** | Параллельный запуск на выбранные аккаунты; режим оркестратора (`conductor`), который делегирует подзадачи другим аккаунтам через MCP-инструменты `hub_*`. Чекпоинты, ретраи с backoff, отмена, resume после рестарта. |
| **Квоты** | Реальный расход из `kilo.db` профиля + live-события шагов. Окно 24 ч, пороги 80/95/100%, автоперенос очереди на аккаунт со свободным остатком. |
| **Модели** | Живой каталог ai-gateway Kilo: free/paid, пометка обучаемости, варианты reasoning. Пресеты по ролям. |
| **MCP** | Встроенный `hub` для делегирования, файловый, git, fetch, Playwright и свои серверы — отдельно на каждый аккаунт, проверка через `tools/list`. |
| **Git** | Задача в отдельном worktree с веткой `agent/<account>/<task>`; diff, merge, rebase, discard из панели. |
| **Диагностика** | `nk doctor` / панель «Настройки»: проверка Node, Kilo CLI, профилей, авторизации и команд `kiloN`. `nk repair` восстанавливает конфиги, пути в `kilo.db` и шиммы после переноса папки. |
| **Уведомления** | Telegram (по желанию): события задач, агрегация, ретраи по `retry_after`. |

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

Требования: **Node.js 22+** и **Kilo CLI** (`npm i -g @kilocode/cli`).
Установщик проверит оба и предложит поставить Kilo, если его нет.

| ОС | Установка | Запуск |
| --- | --- | --- |
| Windows | двойной клик `install.bat` | `platform/windows/launch.vbs` (без консоли) |
| macOS | двойной клик `install.command` или `./install.sh` | `platform/macos/launch.command` |
| Linux | `./install.sh` | `./platform/linux/launch.sh` |
| Любая ОС | `node bin/install.js -n 3 -y` | `npm run launch` |

Что делает установщик:

1. спрашивает число аккаунтов (1..9);
2. создаёт `profiles/accountN`, `projects/accountN`, конфиги Kilo и `AGENTS.md`, git-идентичность;
3. ставит команды `kilo` и `kilo1..kiloN` в PATH — они работают **из любой папки**
   и запускают Kilo с нужным профилем без поднятого пульта;
4. чинит абсолютные пути в перенесённых `kilo.db`.

Повторный запуск безопасен: профили, вход и история сессий сохраняются,
недостающие аккаунты добавляются.

Запуск: `bin/launch.js` — единая точка входа. Если пульт уже запущен, откроется он же;
иначе сервер стартует в фоне и браузер открывается на **фактическом** порту
(при занятом 4577 берётся следующий). Остановка — кнопка в панели, `Ctrl+C` или `nk stop`.

Первый вход: в панели у аккаунта без токена нажмите **«Войти»** — откроется
`kilo auth login` в изолированном профиле; после входа пульт подхватывает токен сам.

## Интерфейс

| Тёмная тема | Светлая тема |
|---|---|
| ![Панель Kilohub, тёмная тема](docs/qa/after/after-dark-1440.png) | ![Панель Kilohub, светлая тема](docs/qa/after/after-light-1440.png) |

Скриншоты из QA-прогона (`docs/qa/after/`); актуальный набор визуальных
проверок — Playwright-сьюты `tests/block*.spec.js` и `ui-checks.spec.js`.

## Как это устроено

```mermaid
flowchart TB
    Browser["Браузер<br/>127.0.0.1:&lt;port&gt; + SSE"]
    Server["core/server.js<br/>REST + SSE · X-NK-Token · single-instance lock"]
    Scheduler["core/scheduler.js<br/>очередь: 1 задача на аккаунт"]
    Supervisor["core/supervisor.js<br/>spawn Kilo CLI · JSON-события<br/>чекпоинты · ретраи · отмена"]
    HubMCP["mcp/hub-mcp.js<br/>stdio MCP: hub_delegate / wait / result"]
    CLI["Kilo CLI<br/>профиль accountN (XDG-изоляция)"]
    GW["ai-gateway.kilo.ai<br/>модели · probe авторизации"]
    Profiles[("profiles/accountN/<br/>auth.json · kilo.db · kilo.json")]

    Browser --> Server
    Server --> Scheduler --> Supervisor --> CLI
    CLI --> HubMCP -->|HTTP + токен из файла| Server
    Server --> GW
    CLI --> Profiles
```

Ключевые решения:

- **Токенами владеет Kilo CLI.** `profiles/accountN/data/kilo/auth.json` пишет и
  обновляет сам Kilo; Kilohub только читает его (для probe и маскирования в логах)
  и никогда не переписывает. Поэтому код Kilohub можно переписывать и переносить,
  не теряя логины, — достаточно сохранить дерево `profiles/` или указать `NK_HOME`
  на старый корень.
- **Изоляция через окружение.** Каждый запуск Kilo получает свои `XDG_*_HOME` и
  `GIT_CONFIG_GLOBAL`. Kilo запускается напрямую по бинарю (`node …/@kilocode/cli/bin/kilo`),
  а не через глобальный шим — иначе он уйдёт в чужой домашний профиль.
- **Состояние — атомарные JSON** в `data/` (tmp+rename, mode 600), а не БД:
  один процесс-владелец, переживает рестарт, легко копируется.
- **Проверка авторизации — реальным инференсом** (`max_tokens=1`): `GET /models`
  возвращает 200 даже с мёртвым токеном и для проверки не годится.

## Аккаунты и профили

- **Добавить:** повторно запустите установщик с большим `-n` — существующие профили не тронутся.
- **Удалить:** панель (карточка аккаунта → «Удалить профиль») или `nk profile rm <N> --yes`.
  Удаление профиля безвозвратно удаляет его токен и данные; профили со старшими
  номерами сдвигаются вниз (`account3` становится `account2` и т.д.), их логины
  сохраняются. Пока на сдвигаемых аккаунтах есть активные задачи, удаление вернёт ошибку —
  сначала остановите задачи. Последний профиль удалить нельзя.
- **Починить:** `nk repair` (или кнопка в «Настройках») пересоздаёт конфиги,
  git-идентичность, чинит пути в `kilo.db` и переустанавливает шиммы `kiloN`.
  `nk doctor` только показывает диагноз.
- **Удалить всё:** `nk uninstall` снимает шиммы `kilo*` и оставляет данные;
  `nk uninstall --purge --yes` дополнительно удаляет `profiles/`, `projects/`,
  `worktrees/` и `data/` (код проекта не трогается).

## CLI-справочник

| Команда | Описание |
| --- | --- |
| `kilo` / `kilo1..kiloN` | Kilo CLI с профилем аккаунта из любой папки (`kilo` сначала спрашивает номер) |
| `nk start` / `nk stop` | запуск / остановка пульта |
| `nk status` | аккаунты, квоты, очередь |
| `nk task "…" [--agents 1,3] [--role code] [--model …]` | задача аккаунтам |
| `nk run --accounts all\|1,3` | прямая TUI-сессия Kilo без пульта и хаба |
| `nk open <account>` | открыть TUI аккаунта в терминале |
| `nk models [--refresh] [--free]` | каталог моделей; `--set`/`--apply` — пресеты |
| `nk mcp list\|apply\|verify\|add\|remove` | MCP-серверы аккаунтов |
| `nk quota <account> [--limit\|--offset\|--calibrate\|--clear]` | счётчик квоты |
| `nk git <task> [diff\|merge\|rebase\|discard]` | работа с worktree задачи |
| `nk doctor [--json]` / `nk repair` | диагностика и починка установки |
| `nk profile rm <accountN\|N> --yes` | удалить профиль с перенумерацией |
| `nk uninstall [--purge --yes]` | снять шиммы; с `--purge` — удалить и данные |

## Конфигурация

Основные переменные окружения (значения по умолчанию — в `.env.example`):

| Переменная | Назначение |
| --- | --- |
| `NK_HOME` | корень runtime-данных (`data/`, `profiles/`); по умолчанию — папка кода. Позволяет держать данные отдельно от кода и не перелогиниваться при замене кода. |
| `NK_PORT` | порт пульта (по умолчанию 4577; при занятости берётся следующий) |
| `NK_ACCOUNTS` | число аккаунтов (1..9), переопределяет `data/accounts.json` |
| `NK_OPEN=0` | не открывать браузер автоматически (тесты, автоматизация) |
| `KILO_CLI_BIN` | явный путь к бинарю Kilo CLI |
| `NK_ENABLE_PROVIDERS=1` | экспериментальные провайдерные ключи (по умолчанию выключены) |

## Безопасность

- Сервер слушает только `127.0.0.1`; все API-вызовы требуют `X-NK-Token`
  (32 случайных байта, файл mode 600, сравнение в постоянном времени),
  проверяются `Host`/`Origin`, тело ограничено 2 МБ, на панель выставлен CSP.
- Секреты маскируются в логах и никогда не отдаются в API/UI; файлы состояния — mode 600.
- **Модель доверия — локальная и однопользовательская.** Защита агентов правилами
  `permission` в `kilo.json` — best-effort, а не песочница: процесс Kilo работает
  с правами пользователя, а токены лежат в profiles на диске. Не запускайте панель
  на недоверенных задачах и не публикуйте порт наружу. Подробнее — в
  [docs/DECISIONS.md](docs/DECISIONS.md).

<<<<<<< HEAD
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

## Разработка

```bash
npm ci            # зависимости разработки (eslint, playwright)
npm test          # интеграционные тесты на fake-kilo: API, задачи, квоты,
                  # MCP, git, делегирование, безопасность, установщик.
                  # Сеть и настоящие профили не затрагиваются, браузер
                  # в тестах не открывается (NK_OPEN=0).
npm run test:ui   # Playwright UI-тесты (headless Chromium)
npm run lint
npm run smoke     # осторожнее: настоящий Kilo CLI и настоящие квоты
```

Структура репозитория:

```text
core/      сервер, планировщик, supervisor, квоты, модели, MCP, git, doctor
bin/       CLI: launch, install, nk, kilo, setup, install-cli
mcp/       hub-mcp — делегирование между аккаунтами по stdio MCP
web/       панель: index.html + app.js + app.css (без сборки)
platform/  платформенные оболочки Windows/macOS/Linux
tests/     run-tests.js (fake-kilo), Playwright-спеки
docs/      архитектурные решения и журналы разработки
profiles/, data/, worktrees/, projects/   runtime (в .gitignore)
```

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

## Решение проблем

| Симптом | Что сделать |
| --- | --- |
| «Kilo CLI не найден» | `npm i -g @kilocode/cli` или `KILO_CLI_BIN=/path/to/kilo` |
| Аккаунт «нужен вход» после переноса папки | `nk doctor`, затем вход через панель; токены при переносе могли протухнуть — наличие файла ≠ валидность |
| `Unexpected server error` у Kilo | `nk repair` (чинит пути в `kilo.db`) или перезапуск пульта |
| Панель: «уже запущена» | второй экземпляр блокируется lock-файлом; это нормально |
| `kiloN: command not found` | `nk repair` переустановит шиммы; откройте новый терминал, чтобы PATH обновился |
| Всё сломалось после переезда | остановить пульт, `nk doctor` для диагноза, `nk repair` для типовых поломок |

## Вклад и лицензия

См. [CONTRIBUTING.md](CONTRIBUTING.md). Лицензия — [MIT](LICENSE).
