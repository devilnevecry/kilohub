# Kilohub — Progress Log

## Block 0: State and Build
- git initialized, initial commit created
- node --check: all 22 JS files pass
- npm test: 82/82 passed
- start.bat: verified working
- 2026-11-27 (verify): 22/22 JS files pass `node --check`; `await`-error near server.js:580 does not exist (handleApi closes at line 666, no U+FFFD in UTF-8 source)
- 2026-11-27 (verify): npm test 82/82 green
- 2026-11-27 (fix): removed references to missing fonts/InterVariable*.woff2 from web/index.html — browser console had a 404; system fonts are used instead
- 2026-11-27 (verify): start.bat starts panel on http://127.0.0.1:4577; Playwright console check = 0 errors, 5 account cards rendered

## Block 1: Minor UI Fixes
- SVG status icons in task list
- Error reason line on error cards
- MCP icon with tooltip
- Кому block layout fixed
- Toggle switches in separate rows
- Light theme sidebar
- 2026-11-27 (done): all 6 items implemented. Real fixes found along the way: `a.lastError` used instead of nonexistent `a.error` (reason never rendered); `running` alias added to STATUS_ICON (was showing `·`); `:free` stripped from task rows and model tooltip; worktree toggle no longer reset on every re-render; aria-checked maintained via setAttribute.
- 2026-11-27 (verify): `npx playwright test tests/block1.spec.js` — 6/6 passed (DOM metrics, not screenshots). `npm test` — 82/82 passed.
- Free badge separate from model name
- Verified via Playwright DOM tests

## Block 2: Retry/Continue
- Checkpoints (checkpointStep, checkpointData) in state
- 5 action buttons in drawer (retry-step, continue-from, skip-step, change-model-retry, stop)
- 5 new API endpoints
- Exponential backoff + jitter auto-retry for transient errors
- No retry for 401/403/invalid key
- Shared code path for orchestrator and solo
- Status: Implemented, 82 tests pass
- 2026-11-27 (done): repaired the implementation. Real bugs fixed: `scheduler is not defined` in scheduleRetry (uncaught exception killed every auto-retry); checkpointStep/checkpointData were never written at runtime (now written on each step_finish); `continue-from` restarted from scratch (now passes `--session <id>` and a "skip steps 1..N" prompt to Kilo CLI); publicTask did not expose checkpoint/retry fields; `retry` created TWO tasks per click (duplicate handler); timeout errors were never retried; duplicate isTransientError/retryDelay declarations removed; backoff and timeout configurable via env (NK_RETRY_BASE_MS/NK_RETRY_MAX/NK_RETRY_CAP_MS/NK_TASK_TIMEOUT_MS); pending retries restored after panel restart via retryAt in state; skip-step now creates a real continuation task.
- 2026-11-27 (verify): npm test 111/111 green (new section 13 covers 429/5xx autoretry, 401 no-retry, 3 failures, checkpoint + continue-from with session reuse, retry-step, skip-step, change-model-retry, stop, restart). Playwright `tests/block2.spec.js` 2/2 (task-row action slot, drawer metadata). `node --check`: 24/24 files.

## Block 3: Providers per Account
- core/providers.js: Provider CRUD, Account-Provider bindings, AES-256-GCM encrypted key storage
- Master key stored outside project (APPDATA/Library/.config)
- 12 API endpoints in server.js
- config.js updated to use provider config
- Agent modal UI with providers section
- verifyKey: real HTTP request to /models endpoint
- migrateFromKiloHub: creates default Kilo Gateway provider
- Status: Implemented, 82 tests pass
- 2026-11-27 (done): rewritten core/providers.js (old file had mojibake comments). Fixed critical plaintext key leak into providers.json (only AES-256-GCM encrypted files under data/keys/ now), removed plaintext apiKey from GET /provider-config, whitelisted provider fields, made provider id immutable, cleaned key files on delete. verifyKey is now a real HTTP request (OpenRouter/OpenAI/Anthropic/custom, 401/403 -> "неверный ключ", network/5xx -> "не удалось проверить"). migrateFromKiloHub implemented: backup, idempotent bindings, key refresh. Master key stored in APPDATA/Kilohub (outside project, ACL restricted), isolated via NK_HOME/NK_MASTER_KEY_FILE in tests and fail-fast on access errors. Added provider fallback: 401/invalid-key marks binding failed for 5 min and config.syncAgent picks the next provider by priority. API changes now re-sync the account config. UI: key show/hide button, masked keySet badge, working edit (was TODO), fixed duplicate listeners and `models is not defined` modal crash.
- 2026-11-27 (verify): npm test 123/123 green (new section 14 covers encryption, no plaintext in API/files, two accounts/different keys, real verifyKey 200/401, fallback, idempotent migration). Playwright `tests/block3.spec.js` 2/2 (password default/toggle, mask in DOM and no plaintext). `node --check`: 25/25 files.

## Block 4: Telegram Notifications
- core/telegram.js: notify, debounce, retry queue, formatMessage templates
- 4 API endpoints (/api/telegram GET/POST, /test, /import)
- Hook in supervisor.js for task_done and task_error
- importFromKiloHub: reads .env from kilo-hub
- Status: Implemented, 82 tests pass
- 2026-11-27 (done): rewrote core/telegram.js. Implemented 30-second aggregation with repeat counter (was dropping events), persistent retry queue with 429 retry_after support and 5xx retries, TG_API_BASE/global fetch hook for mocked tests, all 5 events now wired (task_done/task_error in supervisor; task_need_input from text output; quota_exhausted in quota.markLimit; orchestrator_stopped in supervisor.cancel). Import from kilo-hub now uses cross-platform path (USERPROFILE/os.homedir/KILO_HUB_HOME), BOM+inline-comment+PASTE_ parsing, excludes account5. GET /api/telegram no longer exposes tokens/chat id (masks + flags only), POST import returns its result, UI race fixed (config loaded/rendered before listeners attached), connection status badge added, adminId/debounceMs configurable.
- 2026-11-27 (verify): npm test 144/144 green (new section 15: mock Bot API send, aggregation with counter, 429 retry, event filters, all 5 hooks, account5 block, no secrets in API/messages/logs, idempotent .env import). Playwright `tests/block4.spec.js` 2/2. `node --check`: 26/26 files.

## Block 5: Click-to-Run
- launch.vbs: starts server without console window, opens browser
- start.bat: remains as fallback
- Status: VBS launcher created
- 2026-11-27 (done): added `bin/launch.js` — single cross-platform entry point (second-instance guard via server.json + /api/health, health polling instead of a fixed sleep, opens the ACTUAL port from server.json, logs errors to data/logs/launcher.log). `openBrowser()` in server.js now supports win32/darwin/linux. Added `launch.command` (macOS), `launch.sh` (Linux), fixed `start.bat` to call the launcher, rewrote `launch.vbs` to drop the hard-coded port, added `npm run launch`, removed `*.vbs` from .gitignore (the launcher had never been committed!), added eol rules for .cmd/.vbs/.sh/.command.
- 2026-11-27 (verify): npm test 149/149 green (new section 16: fresh launch, actual port, second instance keeps the same pid, busy port -> next free). Real manual checks: `node bin/launch.js` with a running server printed "уже запущен" and kept the pid; from scratch printed "готов: http://127.0.0.1:4577"; with 4577 occupied printed "готов: http://127.0.0.1:4578". `node --check`: 27/27. macOS/Linux launchers: code review only, not checked on a real OS.

## Block 6: Cross-Platform Audit
- .gitattributes created with line endings
- CI workflow: windows/macos/ubuntu matrix
- Platform-specific code identified (taskkill, powershell, where.exe)
- Status: Audit done, CI workflow created
- 2026-11-27 (done): removed the hard-coded `C:` / `nu11` path in providers.migrateFromKiloHub (now KILO_HUB_HOME or os.homedir()); added shared `core/proc.js` killTree (taskkill on win32, process group/SIGKILL + ps fallback on POSIX) and wired it into supervisor.js + mcp.js; supervisor spawns detached on POSIX. `paths.js`/`mcp.js` use platform-aware `npm root -g`, `where`/`which`, and os.homedir()-based Playwright cache dirs. `terminal.js` now generates POSIX `.sh` scripts with exported XDG isolation and opens x-terminal-emulator/osascript Terminal. CI now runs `npm ci` and `node --check` on ALL JS; release.yml uses `shell: bash` and excludes node_modules/data from archives.
- 2026-11-27 (verify): npm test 159/159 green (new section 17: no C:\/nu11 hardcodes, unified killTree, platform-aware where/which, browser open per OS, POSIX .sh terminal branch, CI npm ci/all JS, buildScript + XDG isolation). `node --check`: 28/28 files. Only real-OS check performed: Windows. macOS/Linux: code review + CI matrix only.

## Block 7: Bug Audit
- ESLint: not yet added
- Edge cases: not yet tested
- Status: Pending
- 2026-11-27 (done): added ESLint 9 flat config (`eslint.config.js`, `npm run lint`, CI step; 0 errors, 18 non-blocking warnings). Fixed critical XSS: `esc()` previously performed identity replacements — now real HTML escaping. Fixed: `aria-checked` property -> setAttribute, theme defaults to `prefers-color-scheme`, drawer close timer cancelled on reopen, drawer empty-state no longer shows stale buttons, ASCII RAF/ResizeObserver duplication, 429 auto-retry no longer fights quota.limit (retries wait out the limit and are pulled forward when `clearLimit` is called), second server no longer starts when a live pid exists but health is slow, self-assign in quota.js.
- 2026-11-27 (verify): npm test 164/164 green (section 17 extended with XSS/theme/aria/drawer/ASCII assertions). Playwright `tests/block7.spec.js` 5/5 (XSS via DOM, theme light default, aria-checked click, drawer timer, ASCII source). `npm run lint`: 0 errors. `node --check`: 29/29 files.

## Block 8: Git Prep
- .gitignore updated (test-results, docs/qa, *.vbs)
- .gitattributes created
- .env.example created
- LICENSE.draft created (MIT)
- CI and release workflows created
- Secret scan: no secrets found
- Personal path scan: no personal paths in code
- Status: Mostly complete
- 2026-11-27 (done): аудит секретов в файлах и ИСТОРИИ — реальных секретов нет (только тестовые фикстуры в tests/). Удалена мусорная директория `data /` с копиями токенов/ключей. Из Git-индекса удалены 63 PNG `.playwright-mcp/` и 57 из 60 PNG `docs/qa/`, оставлено 3 скриншота; удалён `test-results/.last-run.json`. `.gitignore` дополнен (*.key/*.pem/id_rsa/*.tmp/*.bak/dist/build/coverage/.DS_Store/!.env.example/data */). `.gitattributes`: убрана бессмысленная строка node_modules/. `.env.example` дополнен реальными переменными. Восстановлены и закоммичены UTF-8 README.md и PROGRESS.md, обновлён TEST_USAGE.md. Добавлены CHANGELOG.md (версия 1.0.0) и LICENSE на базе MIT draft (имя владельца — плейслолдер `[YOUR NAME]`, пользователь подтвердит). Релизный workflow покрывает 3 ОС с archive exclude.
- 2026-11-27 (verify): npm test 180/180 green (section 18: ignore rules, no personal paths, docs, screenshots count). `npm run lint`: 0 errors. `node --check`: 29/29. `git status --porcelain -uall`: секретов в индексе нет.

## Block 9: macOS и перенос профилей между ОС
- 2026-12-01 (done): воспроизведён сбой macOS `kilo` → «Какой аккаунт использовать?» → `Error: Unexpected server error. Check server logs for details.` Причина: профили скопированы из Windows, в `profiles/*/data/kilo/kilo.db` таблица `project` хранит `C:/Users/...`; Kilo не может инициализировать проект. Добавлен `core/kilo-db.js` — переносит worktree/sandboxes/project_directory на текущий корень, только на существующие пути; вызывается из `bin/kilo.js`, `bin/setup.js sync` и `startBootstrap()`. Проверено: TUI открывается у всех 5 аккаунтов, сессии сохранились (account1 23, account2 33, account3 12, account4 8, account5 1).
- 2026-12-01 (done): macOS-ярлыки — восстановлен бит выполнения (`launch.command`, `activate.sh`, `*.sh`), снят quarantine, корневые форвардеры выбирают `macos/`; `stop.sh` работает из любого cwd; `nk` учитывает `NK_HOME`; README дополнен лечением прав/карантина.
- 2026-12-01 (verify): `npm test` 301/301 (новая секция 30 — ремонт путей kilo.db; исправлено сравнение `/var` → `/private/var`, тесты останавливают серверы). `npm run lint`: 0 ошибок. Проверен точный пользовательский сценарий `kilo` → выбор 1 → TUI.

## Block 10: установщик и настраиваемое число аккаунтов
- 2026-12-01 (done): добавлен `bin/install.js` (+ `install.bat`, `install.command`, `install.sh`, `macos/linux`-ярлыки). Проверяет Node 22+ и Kilo CLI, предлагает `npm i -g @kilocode/cli`, спрашивает число аккаунтов 1..9, создаёт `profiles/accountN`, `projects/accountN`, конфиги/AGENTS.md/git-идентичность, пишет `data/accounts.json`, чинит пути и ставит шиммы `kilo`, `kilo1..kiloN`.
- 2026-12-01 (done): `AGENT_IDS` больше не хардкод — считается из `data/accounts.json` (fallback: существующие профили, затем 5), `NK_ACCOUNTS` для тестов. Обновлены runner, `kilo`, `nk`, setup, server, scheduler, quota, auth, models, mcp, providers, telegram, web (панель строит список аккаунтов из snapshot).
- 2026-12-01 (done): `core/kilo-db.js` чинит не только `kilo.db`, но и `data/state.json` (project агентов, project/worktreeDir/logFile задач) — после переноса с Windows панель больше не смотрит на `C:\...`.
- 2026-12-01 (verify): установка в чистый `NK_HOME` (3 аккаунта → 5 → 2), повторный запуск сохраняет данные; шиммы добавляются/удаляются по числу аккаунтов. `npm test` и `npm run lint` — см. итоговый прогон.

## Block 11: Реструктуризация в папку Kilohub и чистка путей после клонирования
- 2026-12-01 (done): репо собрано в папку `Kilohub/`: `Kilohub/app/` (исходники: bin/, core/, mcp/, web/, tests/, scripts/, presets/, package.json; runtime: data/, profiles/, projects/, worktrees/), `Kilohub/platform/` (windows/, macos/, linux/, activate.ps1/sh), `Kilohub/docs/`, корневые `install.bat` / `install.command` / `install.sh`.
- 2026-12-01 (done): корневые форвардеры переведены на новые пути: `install.command` → `bin/install.js`; `install.bat` → `platform\windows\install.bat`; `install.sh` → `platform/$OS/install.sh`; платформенные ярлыки → `$DIR/../bin/...` / `%~dp0..\bin\...`; launch → `cd $DIR/../.. && node bin/launch.js`.
- 2026-12-01 (done): `.gitignore` обновлён под `Kilohub/docs/qa/*` и `Kilohub/app/config/local.json`; CI/release — `working-directory: Kilohub/app`; `scripts/check-release.js` определяет ROOT/PKG_ROOT по наличию LICENSE; тесты переведены на `PROJECT`/`REPO`.
- 2026-12-01 (done): `Kilohub/README.md` переписан под новую структуру (Kilohub/, app/, platform/, docs/).
- 2026-12-01 (verify): `node --check` 31/31, `npm run lint` 0 ошибок, `npm run check:release` OK, `npm test` 311/311, чистый git clone → `install.sh`/`install.bat`/`install.command` → 2 аккаунта → всё создаётся.

## Correction (2026-12-13)
- Block 11 выше описывал структуру `Kilohub/app/…` (включая `presets/`); фактическая структура репозитория после коммита `57ca52a` («flat layout») — плоская в корне: `bin/`, `core/`, `mcp/`, `web/`, `tests/`, `scripts/`, `platform/<os>/`, `docs/`. Подкаталогов `app/` и `presets/` нет. Записи выше сохранены как исторический лог; актуальная структура — в README, актуальное состояние Unreleased — в CHANGELOG.
- `docs/LICENSE.draft` удалён: действующий `LICENSE` (Copyright (c) 2026 Kilohub contributors) уже в репозитории, драфт с плейсхолдером больше не нужен.

