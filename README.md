# JossChat

Interactive random video chat web app with shared AR effects. Product requirements live in [`docs/PRD.md`](docs/PRD.md); Kiro steering and specs live in [`.kiro/`](.kiro/).

The repository is a pnpm workspace. Milestone 1 (local AR playground) contains a single package, `apps/web` (Svelte 5 + Vite + strict TypeScript). No backend, database or secrets are needed for M1; the only environment variable is the optional dev-server host list described in [Mobile testing over HTTPS](#mobile-testing-over-https).

## Setup and commands

### Prerequisites

- Node.js `>=22.12.0` (see `engines` in `package.json`)
- pnpm `11.5.3` (pinned in the `packageManager` field). With Corepack: `corepack enable`

### Install

```sh
pnpm install
```

For a clean checkout that must match the lockfile exactly, use `pnpm install --frozen-lockfile`.

### Tracking model assets

```sh
pnpm setup:models
```

Places the MediaPipe files the app loads at runtime from same-origin `/models/` into `apps/web/public/models/`. The app makes no runtime request to a CDN for them.

- `wasm/vision_wasm_internal.{js,wasm}` are copied from the installed `@mediapipe/tasks-vision` package (pinned to an exact version), so they always match the JS bundle.
- `hand_landmarker.task` and `face_landmarker.task` are downloaded once from Google's official model storage (`float16/1`) and verified by SHA-256. Existing valid files are skipped.

These files (about 26 MB) are gitignored and not committed. Run the command after a fresh clone and again after upgrading `@mediapipe/tasks-vision`. `pnpm setup:models --check` verifies the files without copying or downloading and exits non-zero if any are missing or outdated. Without the files, typecheck, unit tests and build still pass, but tracking fails to load in the browser.

### Development server

```sh
pnpm dev
```

Starts the Vite dev server for `apps/web` at <http://localhost:5173/>. Camera access works on `localhost` without HTTPS.

### Type check

```sh
pnpm typecheck
```

Runs `svelte-check` on `apps/web` (sources, e2e specs and configs) with TypeScript `strict` mode from `tsconfig.base.json`. The command fails on any error or warning (`--fail-on-warnings`).

### Production build

```sh
pnpm build
```

Builds `apps/web` into `apps/web/dist/`. Files in `apps/web/public/` are copied as-is, so the model files are included if `pnpm setup:models` has run. The build currently prints Vite's chunk-size warning for the main bundle (about 700 kB minified); the build still succeeds. Preview the build with `pnpm --filter @josschat/web preview`.

### Unit and property tests

```sh
pnpm test
```

Runs Vitest once (`vitest run`) in `apps/web`, including the fast-check property tests. Test files are colocated with their sources as `*.test.ts`. The command exits non-zero if any test fails.

### End-to-end tests (fake camera)

```sh
pnpm --filter @josschat/web exec playwright install chromium   # once, downloads the browser
pnpm test:e2e
```

Runs Playwright (`playwright test`) in `apps/web`. Specs live in `apps/web/e2e/` as `*.spec.ts`. Vitest only runs `src/**/*.test.ts`, so neither runner loads the other's files. Playwright starts the Vite dev server on port 5173. Outside CI it reuses a server that is already running on that port; with `CI` set it always starts its own.

The browser is full Chromium (`channel: 'chromium'`, new headless mode) with `--use-fake-device-for-media-stream`, so the camera is a synthetic FAKE test pattern. Camera grant or denial is set per test through Playwright context permissions (fixture `fakeCameraPermission` in `apps/web/e2e/fixtures/fakeCamera.ts`). These tests check the app's permission flow, track lifecycle, effect switching and fallback controls. They do not verify real cameras, real devices or real tracking quality. Real-device checks follow the manual procedure in [`docs/manual-verification.md`](docs/manual-verification.md), which also holds the results record.

All root scripts forward to the web package via `pnpm --filter @josschat/web <script>`.

## Worker compatibility spike

A dev-only harness at <http://localhost:5173/spikes/worker-compat.html> (served by `pnpm dev`, not included in `pnpm build`) checks whether MediaPipe inference can run in a Web Worker and measures it against the main thread. Usage is described in [`apps/web/src/spikes/worker-compat/README.md`](apps/web/src/spikes/worker-compat/README.md). The decision record is [`docs/spikes/worker-compat.md`](docs/spikes/worker-compat.md); it has not been run on a real device yet, and the Playground keeps inference on the main thread.

## Mobile testing over HTTPS

Browsers only allow camera access in a secure context. `localhost` counts as one, but a phone opening `http://<your-computer-ip>:5173` does not, and the playground then shows "Camera access requires HTTPS. Open this page over an https:// address or on localhost." To test on a phone, put an HTTPS tunnel in front of the web dev server.

Rules:

- Tunnel only the Vite web dev server on port 5173. Do not expose any other local port or dev endpoint (M1 has no API; later milestones add one, and it must not be tunneled).
- The dev server keeps listening on `localhost` only. The tunnel client runs on the same machine and connects to `localhost:5173`, so no LAN exposure is needed.
- The dev server rejects requests whose `Host` is not localhost or an IP address. Allow the tunnel hostname explicitly, and only that hostname.
- Stop the tunnel when you are done. Anyone who knows the address can open the page while it runs.

Steps:

1. Start your HTTPS tunnel tool so it forwards to `http://localhost:5173` and note the public hostname it assigns, for example `abc123.example-tunnel.dev`. Any tunnel that terminates HTTPS and forwards WebSocket traffic (needed for Vite hot reload) works. Examples only, not requirements: `cloudflared tunnel --url http://localhost:5173` or `ngrok http 5173`. Neither is a project dependency.
2. Start the dev server with that hostname allowed, either inline:
   ```sh
   JOSSCHAT_DEV_ALLOWED_HOSTS=abc123.example-tunnel.dev pnpm dev
   ```
   or by setting `JOSSCHAT_DEV_ALLOWED_HOSTS` in a root `.env` copied from [`.env.example`](.env.example). The value is a comma-separated list of exact hostnames; wildcards, schemes and ports are rejected at startup. When unset or empty, only localhost and IP addresses are accepted. Do not commit `.env`.
3. Open `https://<tunnel-hostname>/` in Android Chrome and follow the Android Chrome setup in [`docs/manual-verification.md`](docs/manual-verification.md).
4. Stop the tunnel, then unset the variable or clear it in `.env`, so the dev server goes back to localhost only.

iOS Safari is best-effort until verified on a real device.

### Honesty rule for device results

No feature counts as working on a device until a row in [`docs/manual-verification.md`](docs/manual-verification.md) records a real-run result for it (device, browser version, date, check, pass or fail). Fake-camera e2e results (`pnpm test:e2e`) and unit tests do not count as device results. Rows without a real run stay "not verified", and documentation must not describe those features as working on that device.
