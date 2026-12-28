# Kilohub

Run coding tasks across one to nine isolated Kilo CLI profiles from a local dashboard. Assign a review to one account, send independent tasks to several, or have an orchestrator delegate work. Follow output as it arrives and review changes before merging.

![Kilohub task composer](docs/screenshots/workspace-light-2c0ee1dfa4.png)

[Dark theme](docs/screenshots/workspace-dark-7c2aae18b6.png) · [Account controls](docs/screenshots/accounts-685336a7e1.png) · [Mobile layout](docs/screenshots/mobile-24b6c443fe.png)

## Install

Use a current Node.js 22 LTS patch or newer, npm and Git. Install Kilo CLI for live tasks. The dashboard has no production npm dependencies or frontend compilation step.

```sh
git clone https://github.com/devilnevecry/kilohub.git
cd kilohub
npm install -g @kilocode/cli
npm run setup -- --accounts 2 --no-cli -y
npm start
```

The example creates two profiles without changing your shell PATH. For interactive setup and optional shortcuts, run `npm run setup` instead. Stop the dashboard before changing the account count. The installer can install Kilo CLI if missing. `npm run install:cli` installs Kilohub shortcuts, not the Kilo runtime.

Open the address printed at startup, usually `http://127.0.0.1:4577`. A busy port moves the dashboard to the next available port. Use `npm run launch` to open a browser automatically, or use `platform/windows/launch.vbs`, `platform/macos/launch.command` or `platform/linux/launch.sh`. Stop with Ctrl+C in the foreground terminal or `npm run stop` in another shell.

## Run a task

1. Open **Accounts** and select **Sign in**. Finish authentication in the terminal and browser. On a headless machine use `node bin/nk.js profile login 1`. Verification can send a small billable inference request.
2. Choose **Configure** on the account and set the absolute project path. An empty project field in the composer uses the account project. Select a model under **Models** if the default is unavailable.
3. Start with one account. Choose **Review code** for an editable example, or write a task. **Run options** controls the role, model, project and Git isolation. Press Ctrl+Enter or Command+Enter to submit.
4. Open the task in **History** for output, logs and a diff. Failed runs can retry or resume from a recorded checkpoint. **Stop all** cancels the current batch. New runs can start afterward.

For parallel work use a Git repository with at least one commit. With worktrees enabled, each run starts from committed HEAD on its own branch. Outside Git, tasks run directly in the project directory. Merge and rebase can commit local worktree changes under the profile identity. Review the diff first. Discard deletes the worktree and branch.

Orchestration needs at least two usable accounts. The coordinating account uses the built-in hub MCP server to delegate and collect results. The quota display estimates usage from local records. Calibrate under Settings if it differs from your provider.

## Command line

```sh
node bin/nk.js doctor
node bin/nk.js profile list
node bin/nk.js status
node bin/nk.js task "Explain the latest commit without editing files" --agents account1
node bin/nk.js tasks
node bin/nk.js --help
```

Use **Settings → Run diagnostics** to check your installation. If Kilo is missing, set `KILO_CLI_BIN` to the absolute path of the JavaScript entry point `@kilocode/cli/bin/kilo` before starting. If authentication expires, sign in again and refresh Models. See [configuration and recovery](docs/PROGRESS.md).

## Security

Kilohub is for a trusted, single-user machine. Keep it on loopback. Anyone able to load the dashboard can control local tasks. Do not expose the port through an unauthenticated proxy.

- Kilo runs with `--auto`, which approves operations outside explicit denials. Profiles separate configuration and sessions but share your OS permissions. Only run trusted tasks and projects. Use a separate OS account or VM for stronger isolation.
- Providers can receive prompts and code, charge for usage or train on submitted data. Review provider terms. MCP packages run local commands. Inspect their sources before installation. Telegram notifications can send task details outside your machine.
- Keep `profiles/`, `data/`, `projects/`, `worktrees/`, auth files and environment secrets private. Back up work and profiles before deleting accounts. Never publish logs or screenshots containing tokens or private code.

## Development

See the [test guide](docs/TEST_USAGE.md) for offline simulation, browser tests, live checks and the release archive. [Architecture](docs/DECISIONS.md) · [Changes](CHANGELOG.md) · [MIT license](LICENSE)
