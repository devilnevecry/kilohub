# Integration and recovery guide

## Kilo CLI and profile isolation

Kilohub runs the official `@kilocode/cli` entrypoint using Node and each profile's XDG config/data/state/cache directories. Live model access stays in Kilo's own authentication files. Use Settings → **Run diagnostics** or `node bin/nk.js doctor` before changing anything. `KILO_CLI_BIN` can point at the absolute JavaScript entrypoint `@kilocode/cli/bin/kilo` for nonstandard installations.

The panel does not use a native Kilo orchestrator agent: it runs the native code agent with coordination instructions and its own authenticated hub MCP bridge. The hub uses stdio JSON-RPC and only the local panel API. Its tool names appear in Kilo with the prefix `hub_`: `hub_list_agents`, `hub_quota`, `hub_delegate`, `hub_wait`, `hub_result`, `hub_cancel`. The hub sets a 330-second MCP timeout to accommodate bounded 300-second waits. A parent that exits without delegating is reported as failed; one existing retry is bounded. A parent that exits while children remain active reports that incomplete state instead of falsely claiming success. Child tasks preserve the parent project and isolation.

The local dashboard stores queued/running task IDs durably; a restart reconstructs missing queued entries and marks previously running jobs interrupted. Work in existing task worktrees is retained. Use History to retry or continue; do not blindly repeat a task whose side effects are uncertain. Shared non-worktree project paths serialize. Profile reassignment is explicitly opt-in. Rate-limited accounts are paused until their limit resets; local quota values are estimates, not an assertion of remaining provider credits.

When startup detects an old unverified process PID, it does not terminate an unrelated process. Use OS Task Manager or process diagnostics to determine whether it is really a previous Kilohub process, close only that process, then restart the dashboard. Do not terminate arbitrary PIDs.

Kilo official references: [CLI](https://kilo.ai/docs/code-with-ai/platforms/cli), [MCP in CLI](https://kilo.ai/docs/automate/mcp/using-in-cli), [permissions](https://kilo.ai/docs/customize/agent-permissions), [telemetry](https://kilo.ai/docs/getting-started/settings/product-telemetry). Managed profiles default to `KILO_TELEMETRY_LEVEL=off` and `experimental.openTelemetry:false`. Kilo's provider/network behavior and third-party MCPs remain subject to their own policies.

## MCP

Use the dashboard to select and apply servers per profile. The built-in hub cannot be overridden. A server can respond successfully to a protocol probe without being usable by the current model/client; inspect the reported Kilo state and per-server tools.

```sh
node bin/nk.js mcp list --agent account1
node bin/nk.js mcp apply filesystem git --agents account1
node bin/nk.js mcp install playwright --agent account1
node bin/nk.js mcp verify hub --agent account1
node bin/nk.js mcp verify filesystem --agent account1
```

The pinned filesystem MCP package is `@modelcontextprotocol/server-filesystem@2.6.0`. The Playwright MCP package is `@playwright/mcp@0.0.88`; its install action uses the browser version from that package. Git and fetch use the official Python MCP packages through `uvx`; install `uv` manually if the dependency installer reports a PATH problem. A package may have its own licenses, credentials and network usage; review before enabling it.

Custom servers can use a command array, environment and remote headers. For remote GitHub MCP, use the documented official URL `https://api.githubcopilot.com/mcp/` and an environment reference in remote headers:

```json
{"Authorization":"Bearer {env:GITHUB_TOKEN}"}
```

Set `GITHUB_TOKEN` in the local process environment, with only necessary scopes; never paste an actual token in tracked files. Kilo may also support OAuth, depending on the provider/server. The remote probe verifies a JSON-RPC initialize and tools/list exchange with session headers; 401/403 is an auth requirement, not a successful connection. No automatic OAuth authorization is attempted. For registry metadata and package instructions consult the [official MCP Registry](https://registry.modelcontextprotocol.io/) and the package's own repository.

## Telegram

### Setup and destinations

Use a dedicated Telegram bot and keep its token private. A bot must already be present in a destination and allowed to post there; it cannot magically join or read arbitrary chats. In BotFather create a bot; in your private chat press Start, or manually add the bot to a group you control. For a group, consider whether every member is allowed to see task status. Keep bot privacy mode enabled and avoid granting administrator rights unnecessarily.

Settings → **Telegram**:

1. Save the primary bot token while notifications and commands are disabled.
2. Use **Pair a chat** to generate a one-time pairing code. Send the displayed command to your bot in the desired chat, e.g. a group command addressed to your bot username; press **Find pairing message**.
3. The app uses Telegram's official `getUpdates` and returns only the chat/admin IDs for the exact fresh pairing code. It does not enable anything on discovery or send a message. Inspect the returned destination and save before enabling features.
4. Optionally assign separate bot tokens to individual profiles. Notifications use that profile's token first and the primary token as fallback. Test only by clicking **Send test**.
5. Enable detailed notifications only if every intended recipient may see error/hint information. Defaults send minimal task IDs/status and duration.

Pairing requires a dedicated bot without another polling consumer or webhook. It intentionally doesn't delete webhooks or acknowledge unrelated messages. If a reused bot has many pending updates, create a fresh dedicated bot. The settings UI can also accept manually obtained numeric chat and admin IDs. Normal private chat IDs are positive; group/supergroup IDs are negative.

### Commands

The bot command service is entirely opt-in and needs a primary token, an exact chat ID and an exact admin user ID. Other senders, other chats, forwarded messages, outdated messages and arbitrary text are ignored. A group supports `/status`, `/agents` and `/help` for that admin only, with no prompt or code details.

Private-chat task commands:

- `/task account1 Add a regression test for the parser`
- `/task orchestrator Review the project and delegate independent checks`
- `/confirm <one-time-code>` within two minutes, from the same admin/chat.

Confirmation creates one local task using the configured profile's project and Git isolation; it does not echo your prompt to Telegram. A duplicate confirmation is rejected. The queue has a conservative Telegram creation throttle, and the emergency stop flag blocks creation. Commands do not control arbitrary paths, merge branches, modify credentials, answer other users or run shell commands directly. A task still runs Kilo with the same permissions as a dashboard task, so only your private admin chat should authorize it.

Disable commands before pairing with a different chat. Disabling delivery/changing credentials clears pending notifications; transient errors retry with rate-limit backoff, while invalid authorization is not retried blindly. Telegram's documented API is [here](https://core.telegram.org/bots/api). Configuration is saved in local `data/telegram.json` with restrictive file permissions where supported; the dashboard API returns masked presence flags. Rotate credentials through BotFather if exposed.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Dashboard starts on a different port | Use the printed URL; hub config is synced to that actual port before dispatch. |
| Model list slow/unavailable | Dashboard still responds using cached metadata. Sign in, then explicitly refresh Models. |
| Hub tool unavailable | MCP → select the correct profile → Verify hub; confirm Kilo version and run diagnostics. |
| MCP requires authentication | Configure its documented environment variable/headers locally. Do not embed tokens in command strings. |
| Task remains queued | Inspect active task, profile status, quota limits, emergency-stop flag and whether a shared folder is occupied. |
| Telegram reports 401/403 | Check token and bot membership, rotate stale credentials and save. |
| Telegram commands report 409 | Another webhook/polling consumer may own the bot. Use a dedicated bot; never delete an unrelated webhook. |
| Repair after moving directory | Close running Kilo processes, keep a backup of profiles, and run diagnostics/repair. |
