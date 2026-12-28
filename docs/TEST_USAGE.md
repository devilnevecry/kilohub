# Development and validation

Use a current Node.js 22 LTS patch or newer. Run from the checkout root.

```sh
npm ci
npm run lint
node --test tests/profile-cli.test.js tests/reliability.test.js
npm test
npm run test:reliability
npx playwright install chromium
npm run test:ui
npm run check:release
npm audit --audit-level=high
```

If the browser CDN is unavailable, use an installed Chromium with `KILOHUB_CHROMIUM=/usr/bin/chromium npm run test:ui`. This disables video recording and keeps failure screenshots.

The integration suite starts local servers, creates disposable Git repositories and simulates the CLI, gateway and Telegram. Fake mode refuses production Telegram endpoints; only an explicit loopback transport is allowed. The reliability suite covers durable queue recovery, process identity, scoped MCP, remote JSON-RPC, private bot confirmation and shared-directory serialization. The UI suite uses a single Chromium worker. The suites reset their own homes under `data/_test-home` and `data/_ui-test-home`. Do not use those paths for personal data or run two copies of the same suite concurrently.

## Local simulation

On a POSIX shell, start an isolated dashboard without signing in.

```sh
NK_HOME="$(mktemp -d)" NK_FAKE_KILO=1 NK_FAKE_MODELS=1 NK_NO_TERMINAL=1 TG_API_BASE=http://127.0.0.1:9 npm start
```

Check the printed address and request `/api/health`. Confirm the response has `ok` set to true. Submit a task, check the status transition in History and open the output. Simulation exercises scheduling and rendering without paid inference. Stop with Ctrl+C.

## Live checks

Run `npm run smoke` only in a separate test home with Kilo CLI installed, at least three authenticated test profiles and no active dashboard. This sends live requests, may incur charges, creates temporary access-control canaries and writes a report under `data/`. Use disposable project folders. Review the report before making live compatibility claims.

## Packaging

Node serves the source files directly. There is no transpiler or production dependency installation. The release workflow packages the Git tree and verifies that local state and credentials are absent. To build a local Linux archive from a committed revision, run the following.

```sh
git archive --format=tar.gz --prefix=kilohub/ -o /tmp/kilohub.tar.gz HEAD
tar -tzf /tmp/kilohub.tar.gz
```
