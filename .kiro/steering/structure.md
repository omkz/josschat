---
inclusion: always
---
# Project structure and coding rules

One repository, pnpm workspace, one deployable application in production (Hono may serve the built frontend; hosting provider undecided). During development Vite and Hono run separately behind a dev proxy. Create directories and install dependencies only when a feature needs them.

Target layout (grows by milestone):

```text
josschat/
  .kiro/steering/             # Persistent guidance
  .kiro/specs/                # Kiro-generated specs
  docs/                       # PRD
  apps/web/                   # M1 onward
    public/models/            # Self-hosted MediaPipe WASM and model files
    src/
      main.ts, App.svelte     # Bootstrap and simple pathname-based view switch
      features/               # Playground, lobby, chat, auth, effects
      engines/                # Framework-independent: tracking/, gestures/, render/, rtc/
      shared/                 # Reusable UI and utilities
  apps/api/                   # M2 onward
    src/app.ts                # Hono app factory
    src/index.ts              # Node entry point
    src/modules/              # auth, matchmaking, signaling, users, moderation
    src/middleware/
    src/infrastructure/       # Runtime, database, TURN credentials
  packages/shared/            # M2 onward: event and signaling schemas, shared types
  pnpm-workspace.yaml, package.json, .env.example
```

Milestone 1 contains only `apps/web` plus the root workspace files. Add `apps/api` and `packages/shared` when M2 needs them. Add `engines/` subfolders as their first file appears.

Rules:
- Modular monolith with lightweight layers. Module files may be `routes.ts`, `service.ts`, `repository.ts`, `schema.ts` as needed. No empty layers, controller classes or DI containers.
- Feature-based frontend. Engines must not import Svelte or UI code. Shared packages must not import app code. No cross-module private imports.
- Prefer small typed functions and explicit state machines. Effects are small typed definitions; a complex effect may bring its own renderer. No DSL.
- Every resource has a disposal path and an error path.
- Prefer same-origin `/api` and `/ws` paths, using a dev proxy.
- Document real setup commands. Root `pnpm dev` must work. No monorepo orchestrator initially.
- Implement in thin vertical slices. A feature is done when behavior, errors, tests and manual verification instructions exist.
- Do not create cloud adapters, deployment configs, databases, login screens or networking code before the milestone that needs them.
