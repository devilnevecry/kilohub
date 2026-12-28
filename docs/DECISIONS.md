# Architecture

Kilohub runs as one local Node.js process. The browser uses semantic HTML, CSS and plain JavaScript. Runtime modules use Node APIs. ESLint, Playwright and accessibility tools are development dependencies only.

- **HTTP** — `core/server.js` binds to IPv4 loopback, checks request origin and token, and exposes a health endpoint. The dashboard receives an initial snapshot and server-sent events. Slow clients reconnect to refresh state.
- **Scheduling** — `core/state.js` persists local state. The scheduler selects available accounts, prepares worktrees and hands tasks to the supervisor. The supervisor streams CLI output, handles cancellation and persists retry checkpoints.
- **Profiles** — `core/paths.js` constructs account-specific configuration, data, state and cache locations. `core/config.js` generates CLI instructions and permissions. Each profile still runs as the current OS user.
- **Delegation** — Kilo starts `mcp/hub-mcp.js` over stdio. The bridge reads the local token from a file and calls the dashboard. Task roles supply instructions to the native code agent. A coordinator run must create child tasks.
- **Git** — A task worktree has a task-specific branch. Retry verifies the registered location and branch before reuse. Destructive cleanup goes through Git. Profile identity checks use Git’s effective author metadata without making a commit.

No public service or remote database is required. External connectivity is needed for provider inference, authentication, package installation and optional integrations.
