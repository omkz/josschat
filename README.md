# JossChat

Interactive random video chat web app with shared AR effects. Product requirements live in [`docs/PRD.md`](docs/PRD.md); Kiro steering and specs live in [`.kiro/`](.kiro/).

The repository is a pnpm workspace. Milestone 1 (local AR playground) contains a single package, `apps/web` (Svelte 5 + Vite + strict TypeScript). No backend, database or environment variables are needed for M1.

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

Runs `svelte-check` with `--fail-on-warnings` against `apps/web`.

### Production build

```sh
pnpm build
```

Builds `apps/web` into `apps/web/dist/`. Preview the build with `pnpm --filter @josschat/web preview`.

### Unit tests

```sh
pnpm test
```

Runs Vitest once (`vitest run`) in `apps/web`. Test files are colocated with their sources as `*.test.ts`. Coverage is still limited to the modules that have tests so far.

### End-to-end tests (not yet available)

```sh
pnpm test:e2e
```

Playwright and the `test:e2e` script in `apps/web` have not been added yet. A later M1 task adds them. Until then this command fails with `None of the selected packages has a "test:e2e" script`.

All root scripts forward to the web package via `pnpm --filter @josschat/web <script>`.
