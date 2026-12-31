JossChat
Use English for code, comments, UI, docs and commit messages.
Git
- Run git status --short --branch before editing. Work on staging. The hackathon branch main is read-only. Never commit, merge, rebase or push to it.
- Preserve unrelated edits and untracked files. Stage only task files. Keep spec and implementation commits separate.
- Push, deploy or spend credits only with explicit user approval.
Workflow
- Read the guidance in .kiro/steering/. For new features, check docs/PRD.md and the existing code before planning.
- Use .kiro/specs/<milestone>/. Read requirements.md, design.md and tasks.md in order. Keep new specs short. If asked for discussion, review or specs only, stop before coding.
- Implement the requested tasks in order. Check off completed work and record deviations. For small fixes, add a regression test without creating a new milestone.
- Prioritize desktop Chrome for current AR work. Preserve responsive layouts, keyboard controls and reduced motion. Keep hidden gestures undisclosed in Home.
Project boundaries
- Keep Svelte 5 UI in apps/web/src/features/ and framework-independent TypeScript in apps/web/src/engines/. Keep Hono in apps/api/. Never import app code into packages/shared/.
- Reuse existing tracking, render and RTC paths. Keep per-frame data outside Svelte state. Clean up timers, listeners, media tracks and GPU resources on teardown.
- Mirror only the preview. Keep local effects audio out of the outgoing microphone track. Validate peer events and ignore stale Match callbacks.
- Preserve guest preview and tester-only matchmaking. Never log chat text, raw media, landmarks or secrets. Keep moderation reports metadata-only.
Verification
Run commands from the repository root. See docs/development.md for setup.
- Start locally with pnpm dev. Use /playground for local AR checks.
- Run targeted tests first, e.g. pnpm --filter @josschat/web exec vitest run src/features/chat/FireballImpact.svelte.test.ts.
- At milestone completion, run the checks in the spec. Workspace checks are pnpm test, pnpm typecheck and pnpm build (web build). Use pnpm test:e2e for browser flows and pnpm --filter @josschat/web test:perf for synthetic performance checks.
- Report results, skipped checks and blockers. Leave real-device and two-person checks pending until observed. Never present synthetic timings as laptop measurements.