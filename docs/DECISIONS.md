# Kilohub — решения

## 1. Платформа и запуск Kilo
- Kilo CLI 7.8.32 — форк OpenCode. Запускаем **напрямую** `node <npm-global>/node_modules/@kilocode/cli/bin/kilo`, а не через `kilo.cmd`: установленный шим переопределяет `XDG_DATA_HOME/STATE_HOME` по `KILO_PROFILE` на `~/.kilo-profiles`, что сломало бы изоляцию Kilohub.
- Путь к bin/kilo ищется динамически: `KILO_CLI_BIN` → `%APPDATA%\npm\node_modules\@kilocode\cli\bin\kilo` → `npm root -g` → `where kilo`. Если не найден — понятная ошибка в панели и логе.
- Каждый профиль получает собственные `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` внутри `Kilohub/profiles/<account>` и `KILO_PROFILE=<account>`. Глобальный `~/.config/kilo`, `~/.local/share/kilo`, `~/.kilo` не читаются и не изменяются.

## 2. Авторизация
- Из kilo-hub перенесён **только** `accounts/<n>/data/kilo/auth.json` в `Kilohub/profiles/<n>/data/kilo/auth.json`. Конфиги, MCP, сессии и БД kilo-hub не копируются.
- **Проверка входа — только реальным запросом инференса.** `GET /api/v1/models` отвечает 200 даже с мёртвым токеном, поэтому статус по нему ложный. Используется `POST https://ai-gateway.kilo.ai/api/v1/chat/completions` с `max_tokens=1`, `stream=false`; модель — первая free из `data/models.json` (fallback: particle-1:free → kilo-auto/free → beam-free).
- Интерпретация: 200 → «вход ok»; 401/403 или `INVALID_TOKEN`/`authentication_required` → «нужен вход»; 429 → токен валиден, но сейчас лимит; 400/404/422 → пробуем следующую free-модель, иначе «не удалось проверить» (не путать с «нужен вход»); сеть → «не удалось проверить».
- Кэш: ok — 30 мин, «нужен вход» — 15 мин, неизвестно — 1 мин. Результат пишется в `data/auth-status.json` и переживает перезапуск, поэтому рестарты не сжигают лимит. Каждый HTTP-probe учитывается в `data/auth-probes.json` (виден в настройках панели).
- Вход: `POST /api/agents/<id>/login` генерирует PowerShell-скрипт с env изолированного профиля и запускает `node <bin/kilo> auth login` в новом окне Windows Terminal. Пока окно открыто, пульт следит за mtime `auth.json`; изменился — делает **один** force-probe и обновляет статус. Никакого опроса сети в ожидании.
- Токены не выводятся в UI/логи/отчёты. Логи редактируются по шаблонам. Профили и data — в .gitignore.
- Факт на 2026-11-27: все 5 токенов из kilo-hub недействительны для инференса (включая account1 — он перестал работать после первой проверки). Панель показывает «нужен вход» и кнопку «Войти»; вход выполняет пользователь.

## 3. Стек
- Node.js без внешних зависимостей в рантайме: http, SSE, `node:sqlite`, `child_process`. Веб — ванильные HTML/CSS/JS, без сборки и CDN.
- Состояние — атомарные JSON в `data/`. Логи — с ротацией. Сервер только `127.0.0.1`.

## 4. Квоты
- «Запрос» = завершённый шаг модели: assistant-сообщение с `tokens.total > 0` в `kilo.db` профиля. Это подтверждено структурой БД (261 user → 4288 assistant) и совпадает с тем, как считал старый hub (`step_finish`).
- Источник истины — `kilo.db` (read-only, `PRAGMA busy_timeout`). Плюс live-события `step_finish` из `kilo run --format json`; объединение по messageID, чтобы не двоить. Для fake-агента — только live-ledger.
- Окно: 24 ч, якорь — настраиваемый час сброса (по умолчанию 00:00 локального времени), индивидуально для аккаунта. Счётчик переживает рестарт (БД + `data/usage/*.json` + `data/state.json`).
- Ручная корректировка: смещение `offset`. Калибровка: пользователь вводит реальный остаток, пульт вычисляет offset так, чтобы счётчик совпал. Хранится история калибровки.
- 80% / 95% — предупреждения, 100% или 429 — статус `limit`; очередь автоматически переносится на аккаунт с максимальным остатком.

## 5. Запуск задач
- Headless: `kilo run <prompt> --format json --agent <role> --model <model> --auto` в отдельном процессе на задачу, cwd = проект или worktree. Один активный run на аккаунт, остальное — очередь.
- Живой вывод — построчный разбор JSON-событий, SSE в панель. Отмена и таймаут — `taskkill /PID /T /F` (Windows), на выходе пульта — зачистка всех детей.
- TUI: новый таб Windows Terminal (fallback PowerShell) со скриптом, который выставляет env профиля и запускает bin/kilo с `--model/--agent` в нужной папке. Это обычный Kilo, поэтому Git/MCP работают из конфига профиля.

## 6. Git
- Свои worktree: ветка `agent/<account>/<taskId>`, дерево `Kilohub/worktrees/<repo>/<taskId>`, база — текущий HEAD проекта.
- Идентичность профиля: `GIT_CONFIG_GLOBAL=profiles/<n>/gitconfig` + `GIT_AUTHOR_*`/`GIT_COMMITTER_*`; `credential.helper=manager`, `safe.directory=*`. Системный gitconfig не трогаем, `~/.gitconfig` не читается.
- Merge/rebase/discard выполняет пульт; при конфликте операция откатывается и возвращается ошибка. Пересечение файлов считается по diff каждого активного worktree.

## 7. MCP
- Реестр JSON: git и fetch — Python (`uvx mcp-server-git` / `mcp-server-fetch`), filesystem и playwright — npm (`npx -y ...`). Свои серверы — command или URL.
- Применение пишет `mcp` в `profiles/<n>/config/kilo/kilo.json`. Проверка — `kilo mcp list` в env профиля: статус и число инструментов.
- Hub-MCP — локальный stdio-скрипт `mcp/hub-mcp.js`, который ходит в API пульта. Токен читает из `data/hub.token`, в конфиг не попадает. Подключён всем профилям, оркестратору — обязательно.
- uv при отсутствии ставится через `python -m pip install --user uv`; браузеры Playwright — `npx playwright install chromium`. Все действия логируются.

## 8. Оркестратор
- Роль задачи в пульте — `orchestrator`; в Kilo CLI ей соответствует собственный агент `conductor`, потому что встроенный `orchestrator` ограничивает набор инструментов и скрывает MCP-инструменты.
- В общий AGENTS.md добавлено правило: для работы на других аккаунтах использовать `hub_*` инструменты, а не внутренний `task`.
- Инструменты MCP-сервера `hub`: `list_agents`/`quota`, `delegate`, `wait`, `result`, `cancel`; Kilo CLI показывает их в агент-контексте как `hub_*`.
- `auto` выбирает idle-аккаунт с максимальным остатком, исключая оркестратора. Дочерние задачи видны в очереди и логе, результаты возвращаются оркестратору.

## 9. Провайдеры по аккаунтам (отключены в 1.0.0)
- В 1.0.0 фича «Провайдеры по аккаунтам» отключена. Реализация (клавиши, привязки, проверка, миграция) остаётся в `core/providers.js`, но активируется только при `NK_ENABLE_PROVIDERS=1`.
- По умолчанию API пульта закрывает все `/api/providers*` и `/api/agents/*/providers*`; UI не рендерит раздел провайдеров.
- При включённом флаге `addBinding`/`updateBinding`/`saveKey`/`migrateFromKiloHub` блокируются, поэтому ключи не могут быть сохранены при выключенном флаге.

## 10. Модели
- Живой каталог: `GET ai-gateway.kilo.ai/api/v1/models` (isFree, mayTrainOnYourPrompts, variants) + список ID из `kilo models`. Префикс `kilo/` добавляется для CLI.
- Пресеты ролей ищут Particle-1 / Reflection Beam по факту наличия; если нет — первый free. Хардкода конкретных версий нет.
- Выбор модели хранится на аккаунт, применяется в конфиг и в `--model`; variant передаётся в `kilo run --variant` (TUI поддерживает не все варианты — это ограничение CLI).

## 11. Безопасность
- API слушает только 127.0.0.1, требует `X-NK-Token` и проверяет Origin/Host. Токен API — случайные 32 байта в `data/hub.token`, в UI внедряется в HTML, в логи не пишется.
- Профильные конфиги запрещают агентам читать `Kilohub/profiles`, `Kilohub/data`, `kilo-hub/accounts`, `.ssh`, `.env`.
- Логи редактируются: `sk-*`, `github_pat_*`, `ghp_*`, `Bearer *`, `"access"/"refresh"`, `token=`.

## 12. Перезапуск и целостность
- При загрузке state.json статус `working` сбрасывается в `idle`, а задачи в статусе `running` помечаются `error` («Прервано перезапуском пульта») — пульт никогда не показывает фантомные запуски.
- Второй экземпляр сервера определяется по `data/server.json` + `/api/health` и завершается, не трогая state.
- SSE-клиенты получают полный snapshot при подключении; все изменения состояния идут событиями `agent/agents/task/queue/quota/auth/...`.
- Финальная проверка UI и входа выполняется на реальном Kilo один раз (см. TEST_USAGE.md), остальное — на fake-kilo.

## 13. Дизайн-система Apple/Liquid Glass
- Токены в CSS-переменных (8pt grid): spacing, radius, shadows, transitions, z-index, fonts, colors для light/dark.
- Системный стек шрифтов: `-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Inter", system-ui`.
- Liquid Glass панели: `background: var(--glass-bg); backdrop-filter: var(--glass-blur); border: 1px solid var(--glass-border);` + псевдоэлементы для внутренней обводки и specular блика. Максимум 2 уровня стекла.
- Кнопки: капсульные (primary/secondary/tinted/plain/destructive/ghost), scale(0.97) нажатие, spring curve, focus ring.
- Анимации: только transform/opacity, spring/ease-out cubic, 150-400ms, stagger, prefers-reduced-motion = мгновенные.
- ASCII canvas фон: опционально, низкий контраст (~6%), 80x45 ячеек, 15-20 fps, адаптивное снижение качества, OffscreenCanvas-ready, пауза при скрытой вкладке.

## 14. Anti-flicker (stale-while-revalidate)
- Keyed updates: DOM-узлы переиспользуются по `data-key` (id аккаунта/задачи), меняется только изменённое.
- Tween чисел: квота и счётчики плавно анимируются ease-out cubic 350ms при изменении.
- Stale-while-revalidate: при refresh() старые данные остаются на экране, баннер показывает предупреждение об ошибке, но UI не мигает.
- Никаких спиннеров при повторных загрузках; только первая загрузка показывает скелетоны.
- Скролл, фокус, раскрытые меню не сбрасываются при обновлении.

## 15. Исправления UI багов
- Баннер: по умолчанию `hidden`, рендерится только при наличии текста. Класс `.banner` без текста не имеет красного фона. Есть иконка, текст, кнопка «Повторить» для ошибок.
- PowerShell скрипты входа: UTF-8 с BOM (`\uFEFF`) для корректного отображения кириллицы в PS 5.1.
- Проект переименован из NEWkilo в **Kilohub** (оррерия — механическая модель Солнечной системы, метафора оркестрации множества независимых тел).