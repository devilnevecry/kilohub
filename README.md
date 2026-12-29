<div align="center">

<img src="web/favicon.svg" width="66" height="66" alt="Kilohub">

# Kilohub

**English** · [Русский](README.ru.md)

**A local multi-agent workspace for Kilo CLI.**

Run independent coding agents, isolate their changes in Git worktrees, and coordinate them through MCP. One control surface, separate profiles, no hosted dashboard.

[![CI](https://github.com/l0s33r/kilohub/actions/workflows/ci.yml/badge.svg)](https://github.com/l0s33r/kilohub/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-2d5e40?style=flat-square)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-78354f?style=flat-square)](LICENSE)

</div>

![Kilohub interface preview (previous mark; simulated accounts)](docs/screenshots/workspace-dark-ac4663c6a5.png)

[Light theme](docs/screenshots/workspace-light-3bfad6a8f7.png) · [Account controls](docs/screenshots/accounts-c51e62b2da.png) · [Mobile layout](docs/screenshots/mobile-04e7d62d31.png)

## What it does

- **One to nine Kilo CLI profiles.** Isolated configuration, sessions, model choices and local usage estimates.
- **Task queue and worktrees.** Parallel changes in separate Git branches; shared non-Git folders serialize writes. Follow streaming output, inspect files, merge or discard deliberately.
- **MCP orchestration.** Delegate independent tasks using the built-in hub, with depth/fan-out caps, parent-project scope and shared results.
- **MCP configuration.** Per-profile selection, a discoverable registry, built-in filesystem/Git/fetch/Playwright options and real protocol verification. Filesystem scope follows the task's actual working directory.
- **Telegram (optional).** Pair your own chat and bot, receive status notifications and allow an explicit admin to request tasks. Commands are disabled until configured; creating a task requires a second confirmation in a private chat.
- **Local-first UI.** Original static ASCII tracery, dark/light themes, keyboard shortcuts, reduced motion and responsive controls.

Kilohub is not a model provider, and does not create/free credits or bypass provider limits. Kilo and your selected providers remain responsible for model access, billing, and service terms.

## Quick start

Use Node.js **22 or newer**, npm and Git. Install Kilo CLI from its official package. No production npm dependencies or frontend build are required.

```sh
git clone https://github.com/l0s33r/kilohub.git
cd kilohub
npm install -g @kilocode/cli
npm run setup -- --accounts 2 --no-cli -y
npm start
```

Open the address shown at startup (usually `http://127.0.0.1:4577`). The panel automatically finds an available loopback port.

On Windows, use `install.bat` for interactive setup and `platform/windows/start.bat` or `npm run launch` for the dashboard. You can also launch directly with `platform/windows/launch.vbs`, `platform/macos/launch.command` or `platform/linux/launch.sh`. Stop with Ctrl+C or `npm run stop`. Rerunning setup preserves existing profiles; stop all managed Kilo processes before changing the account count, renaming or moving an installation.

### Run a task

1. Open **Accounts → Sign in** for each desired profile. Finish sign-in in Kilo's own terminal and browser. **Verify** explicitly makes one minimal inference request; background status updates only check local credentials.
2. Set the project path under **Configure**, choose a model and inspect whether it is free or paid. An empty project uses the profile's own folder.
3. Describe a task, select the account(s), and choose **Run task**. A Git worktree is recommended for parallel edits; use separate branches rather than editing the same checkout. Reassignment to another usable profile is off unless selected in **Run options**.
4. See **History** for live output, task status, logs, checkpoints and Git changes. Review before merging. A retry never automatically changes to a paid model unless you explicitly opt in via `NK_ALLOW_MODEL_FALLBACK=1`.
5. For orchestration, enable **Use an orchestrator**, choose a coordinating profile and run a task. At least two profiles are required. The coordinator discovers accounts, delegates independent work to the same project, waits for child results and reports failures. Its built-in hub MCP is always enabled. The default limits are two levels of delegation and five children per parent.

### MCP setup

Open **MCP servers**, choose the profile and inspect the server's command/URL before applying it. The built-in hub needs no installation.

| Server | Setup |
| --- | --- |
| Hub | Included; verify the six tools |
| Filesystem | Node/npm; selected scope is the active task's project/worktree |
| Git / Fetch | Python `uvx`; install `uv` if needed |
| Playwright | Install the matching browser using the **Install** button |
| Remote MCP | Add its HTTPS URL and any documented authentication headers |

Use **Verify** to perform a protocol handshake and list tools. A connection test is not proof that every tool or account has permission to execute. The registry uses the official MCP Registry API, with cached/curated fallback if unavailable. Entries that need user configuration are not blindly enabled.

For custom local commands paste a JSON array, e.g. `["npx","-y","some-reviewed-mcp-package@1.2.3"]`; use environment references such as `{env:MY_API_KEY}` rather than hard-coding secrets. On Windows, use an executable or a Node entrypoint rather than an arbitrary batch script. See [the integration guide](docs/INTEGRATIONS.md) for exact commands and troubleshooting.

### Connect Telegram to a private chat or group

1. Create a dedicated bot in [BotFather](https://t.me/BotFather). Open your private chat with it and press Start, or add it to a group you control. Keep its privacy mode enabled; administrator privileges are not required for normal notifications.
2. Open **Settings → Telegram**, paste the **primary bot token**, leave both switches off, and click **Save settings**.
3. Click **Pair a chat**, send the displayed one-time command to the bot in the intended chat, and click **Find pairing message**. For a group, address the bot by its username.
4. Verify the discovered destination, then choose **Enable notifications** and/or **Enable bot commands** and save. **Send test** is an explicit test message. Per-account bot tokens are optional.
5. Use `/status`, `/agents`, or `/help` from the configured admin. In a paired private chat only, use `/task account1 <prompt>` or `/task orchestrator <prompt>`, then send the one-time `/confirm <code>` to submit.

Notifications contain IDs and statuses by default, not prompts or error details. Commands never process arbitrary group conversations, reply to strangers, or run tasks without the private confirmation. If another application uses the bot's webhook or polling, create a dedicated bot instead; Kilohub does not disable another webhook. See [Telegram integration details](docs/INTEGRATIONS.md#telegram).

## CLI

```sh
node bin/nk.js doctor
node bin/nk.js profile list
node bin/nk.js status
node bin/nk.js task "Explain the latest commit without editing files" --agents account1
node bin/nk.js task "Plan and delegate isolated tests" --orchestrator account1
node bin/nk.js tasks
node bin/nk.js mcp list --agent account1
node bin/nk.js mcp verify hub --agent account1
node bin/nk.js --help
```

If installed, `nk` and `kilo1`…`kilo9` are convenience commands. `npm run install:cli` installs those shortcuts, not the actual Kilo runtime. `--allow-reassign` is an explicit CLI opt-in to move a queued task to another usable profile.

## Security and compatibility

Kilohub is intended for a **trusted, single-user computer**. Keep its authenticated HTTP service on loopback; do not expose it to the Internet through an unauthenticated proxy. Profile separation is not an OS sandbox. Kilo's `--auto` mode can modify files, run shell commands and use selected MCPs with your OS permissions. Prompt and repository contents, MCP servers and plugins can be untrusted; use a dedicated VM or OS account if stronger isolation is required. Inspect each external integration and only authorize communication you intend.

Tokens, runtime state and auth files stay under ignored local directories. Agent processes do not inherit panel Telegram secrets. Managed Kilo product telemetry is disabled by default using Kilo's documented configuration. Model providers can still receive prompts and code or charge for inference. Experimental provider bindings remain off by default.

- Tested with Kilo CLI 7.11.3 configuration and command reference; live authenticated inference depends on your specific provider and account.
- Offline tests use simulated CLI/model/auth, local mock MCP and Telegram endpoints. Real Telegram delivery and provider inference require your own credentials and intentional setup.
- Linux is locally exercised; CI is configured for Windows, macOS and Linux. See [Development and validation](docs/TEST_USAGE.md) for the reproducible commands.

## Development

```sh
npm ci
npm run lint
npm test
npm run test:reliability
npx playwright install chromium
npm run test:ui
npm run check:release
```

[Integration guide](docs/INTEGRATIONS.md) · [Architecture](docs/DECISIONS.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
