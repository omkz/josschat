# JossChat

**Meet. Interact. Play.**

JossChat is an interactive random video chat web app for adults. Shared AR gives strangers something fun to do together: transform into a ghost or discover a secret hand-gesture combination to throw a fireball across the screen.

## Demo

- [Live closed beta](https://josschat.onrender.com/) — tester account required.
- [AR playground](https://josschat.onrender.com/playground) — no account required.

Public sign-up is disabled. The current release is a restricted closed beta.

## Features

- One-to-one random video and audio chat.
- Local face and hand tracking, Ghost transformation and cross-screen Fireball.
- Secret gesture combos and manual interaction controls.
- Relay-only Privacy Mode, blocking, reporting and tester administration.
- Responsive web interface with desktop and mobile layouts.

## Tech stack

| Layer | Technology |
|---|---|
| Web | Svelte 5, Vite, TypeScript |
| Computer vision | MediaPipe |
| AR | Three.js, WebGL, GLSL |
| Communication | WebRTC, WebSockets, Cloudflare TURN |
| API | Node.js, Hono, Better Auth |
| Data | SQLite, Drizzle ORM, Zod |
| Testing | Vitest, fast-check, Playwright |
| Deployment | Render |

## Architecture

```mermaid
flowchart LR
    A[Browser A] <-->|WebRTC media and interaction events| B[Browser B]
    A <-->|WebSocket signaling| S[Hono API]
    B <-->|WebSocket signaling| S
    S <--> D[(SQLite)]
    A <-.-> T[TURN relay]
    B <-.-> T
```

Hand tracking and AR rendering run locally in each browser. The API handles authentication, matchmaking, signaling and moderation. TURN relays WebRTC traffic when needed or when Privacy Mode is enabled.

The pnpm workspace contains `apps/web`, `apps/api`, and `packages/shared`.

## Getting started

Requires Node.js 22.12+ and pnpm 11.5.3 (see [package.json](package.json)).

```sh
git clone https://github.com/omkz/josschat.git
cd josschat
pnpm install --frozen-lockfile
pnpm setup:models
```

### Local AR playground

```sh
pnpm --filter @josschat/web dev
```

Open [localhost:5173/playground](http://localhost:5173/playground) and allow camera access. No API or database is required.

### Full application

Copy `.env.example` to `.env` and configure the required API settings using the [development guide](docs/development.md#configuration).

```sh
cp .env.example .env
# Configure .env before running these commands.
pnpm --filter @josschat/api db:migrate --init
pnpm --filter @josschat/api testers create tester1@example.com
pnpm --filter @josschat/api testers create tester2@example.com
pnpm dev
```

Open [localhost:5173](http://localhost:5173/) in two separate browser profiles. Sign in with the two tester accounts and join matchmaking.

Use an HTTPS deployment or tunnel for camera access on other devices. Cross-network connections may require TURN.

### Tests and build

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm --filter @josschat/web exec playwright install chromium
pnpm test:e2e
```

Automated tests use mock media where appropriate; real-device verification is separate.

## Built with Kiro

Development followed milestone-based specs, steering documents and verification checkpoints: local AR, authenticated matchmaking, shared interactions and closed beta readiness. Property-based tests cover Fireball state-machine invariants, gesture hysteresis and adaptive rendering quality.

See [Kiro specs and steering](.kiro/).

## Roadmap

The long-term vision is a social entertainment platform where people can meet, interact, play and build lasting connections. Planned work includes shared AR and face filters, optional multiplayer mini-games, profiles, following, friends, direct messaging and matchmaking preferences. Premium subscriptions and exclusive effects are monetization hypotheses, not current features.

Public launch requires a separate trust and safety review; live payments require provider approval.

## Documentation

| Guide | Details |
|---|---|
| [Product requirements](docs/PRD.md) | Scope, roadmap and safety requirements |
| [Development and testing](docs/development.md) | Environment, model assets, tests and mobile testing over HTTPS |
| [Database operations](docs/database.md) | Migrations, backups, restore and locks |
| [Tester management](docs/tester-management.md) | Accounts, admin and moderation commands |
| [TURN configuration](docs/turn.md) | Relay setup and Privacy Mode |
| [Render deployment](docs/render-deployment.md) | Production hosting and operations |

## License

[MIT](LICENSE). Third-party components remain subject to their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
