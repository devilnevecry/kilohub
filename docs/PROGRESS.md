# Operating Kilohub

## Choosing a home

By default, runtime folders live beside the source. Set `NK_HOME` to an absolute private directory to separate state from code. Use the same value for setup, launch, CLI commands and shutdown. An empty home starts fresh. Stop the server before moving a home. Back up the entire home and any external provider key separately.

Set variables in the calling shell. See [the example settings](../.env.example). `NK_PORT` sets the preferred port. `NK_ACCOUNTS` temporarily overrides the saved number of profiles, from 1 to 9. Unset it before adding or removing a profile.

## Accounts and commands

The interactive installer can add `nk`, `kilo` and numbered shortcuts to your user PATH. Open a new terminal after setup. With shortcuts disabled, use `node bin/nk.js` in place of `nk`.

- Use `nk profile list` to inspect accounts and `nk profile login 1` to authenticate the first one.
- Run `nk stop` before `nk profile add`. Removing a profile deletes its local authentication data and renumbers later accounts. Review any scripts that reference account numbers.
- `nk doctor` diagnoses the current installation. Repair and Sync regenerate managed configuration files. Back up custom changes before either operation.
- For a direct interactive Kilo session, use `nk run --accounts 1`. Dashboard tasks use the noninteractive CLI.

## Diagnosing a run

| Symptom | What to check |
| --- | --- |
| Missing CLI | Install `@kilocode/cli`, check the global npm installation, then restart Kilohub. |
| No models | Sign in, verify the profile and refresh the catalog. Check access to the Kilo gateway. |
| Task stays queued | Check the account’s current task and quota. A rate-limited task can move to an available account. |
| Worktree cannot start | Confirm the repository has a commit, Git is on PATH and the worktree location is free. Preserve any uncommitted changes before resolving a conflict. |
| Server already running | Inspect the address printed by the launcher. Use the same home to run `npm run stop`. |
| No terminal window | Run the profile login command directly. Headless hosts cannot automatically open desktop terminals. |

Check **History** for retry counts and checkpoints. A checkpoint resumes a CLI session when available. It does not roll files back. Check the working directory before retrying a task with external side effects.

## Optional integrations

Use **MCP servers** to enable tools by account. Check the executable and arguments before installing a package or verifying a server. Verification starts the configured server. The hub server is always included.

Telegram is optional. In Settings, enter a chat ID and bot token, select events, save and send a test. Leave a masked value blank to retain it. These settings are local to the home. Keep backups private.
