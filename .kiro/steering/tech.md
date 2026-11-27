---
inclusion: always
---
# Technical steering

## Stack
- TypeScript strict, pnpm workspace, Svelte 5 + Vite (not SvelteKit), Hono on Node.js, SQLite + Drizzle, Better Auth. Tailwind CSS when UI work needs it. Zod for boundary validation from M2. Vitest for unit tests, Playwright for end-to-end checks, fast-check only for state-machine and protocol invariants where it pays off. Do not install a dependency before a task uses it.
- Three.js + GLSL for compositing and effects, native WebRTC. Add Web Audio only if a task needs it. No Python, custom model training, Rust or physics dependency.
- Deployment provider is undecided. Develop locally on Node.js. Production needs persistent storage. Keep provider-specific code out of core logic. Do not commit to Docker, Cloudflare, Render, AWS or any hosting design until the user decides.

## Tracking and rendering
- MediaPipe Tasks Vision. Start on the main thread, measure, then run a Web Worker compatibility spike (module/classic worker, WASM loading, GPU delegate). Move to a worker only if measurements justify it. Feature-detect and fall back in a controlled way.
- Self-host WASM and model files under `apps/web/public/models/`. Do not load them from a CDN at runtime.
- Load only the models the active effect needs. Face and hand run together only if the effect requires both.
- Keep render loop, video frames, landmarks, particles and realtime game state outside Svelte reactive state. Publish only meaningful UI state changes.
- Reuse allocations, limit inference cadence, apply smoothing, hysteresis and debounce, drop stale frames, avoid unbounded queues. Degrade in this order: tracking cadence, render resolution, effect quality.
- Stop tracks, workers, listeners, animation frames and GPU resources on cleanup. Benchmark real performance; never invent measurements.

## Video, audio and AR events
- Send the composited canvas via `captureStream`, with the microphone as a separate audio track. Mirror only the local preview, not the transmitted stream. Handle frozen capture when a tab is backgrounded.
- Cross-screen events use a native WebRTC DataChannel with a versioned, validated, size-bounded protocol. No per-frame server traffic. The receiver decides hit or blocked; the caster renders the reported result. Use relative time, not synchronized clocks. Ignore stale, duplicate and unauthorized events.

## Backend and signaling
- Modular monolith with lightweight layering: routes and validation at boundaries, pure services where useful, repositories only when needed.
- Matchmaking starts in-memory on a single instance. The restricted tester queue is isolated from any public queue.
- Signaling over an authenticated WebSocket. Validate the Origin header on upgrade. Validate every message and apply per-connection rate limits. Bind SDP and ICE to a match ID and the authorized peer. Handle candidates arriving before the remote description, glare (deterministic offerer or perfect negotiation), cancellation, reconnect and timeouts.
- Isolate runtime-specific WebSocket setup and ICE credential lookup.

## Connectivity
- Local development: P2P + STUN.
- TURN fallback is required for connections across networks. Configure it only on the backend with short-lived credentials. Never expose TURN secrets.
- If privacy mode (relay only) is requested and relay is unavailable, fail with a clear message. Never silently fall back to direct connection.
- Mobile testing: HTTPS tunnel to the web dev server only. Do not expose the API or other sensitive dev endpoints. Restrict allowed hosts. Camera access needs HTTPS outside localhost.
- Browser support: desktop Chrome and Android Chrome primary. iOS Safari best-effort until verified.

## Security and privacy
- Explicit media permission and AR consent with instant revoke. Server-side authentication and authorization. Rate limiting. Report and block with metadata only; no automatic screenshots or recordings. No raw media, credentials or landmarks in logs.
- Tester accounts: pre-created email/password through supported Better Auth APIs, public email signup disabled, private credentials, sessions revocable, no admin or payment access. No hardcoded secrets or default passwords. Secure cookies in deployment.
- Adult self-attestation is required for the restricted tester cohort and is not age verification. Google OAuth (P1) does not verify age or gender. Public launch needs a separate trust and safety review.
- Live payments and public matchmaking stay off. Any later billing uses server-verified entitlements and authenticated idempotent webhooks.

## Process
- Run targeted tests and type checks after each milestone. Record manual browser and device tests separately. Never bypass failing checks or label mocked behavior as real. Mocks only in tests.
- Do not deploy or spend credits without approval. Keep `.kiro/` tracked; never commit secrets. English code, comments, docs and commit messages.
