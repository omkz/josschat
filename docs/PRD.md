# JossChat — Product Requirements Document

Status: v0.4 · 4 December 2026

## Product

JossChat is a browser-based interactive random video chat for adults, built in Indonesia for a global audience. The webcam becomes an interaction surface: face transformations and hand-controlled spells break the ice without controllers. The long-term vision is a social entertainment platform where people can meet, interact, play, and build lasting connections. Tagline: "Meet. Interact. Play."

JossChat is a commercial product. The differentiator is the combination of random video chat, computer vision and a shared virtual interaction space, not a set of filters. No claim of being first in market.

Principle: a polished, reliable core experience beats feature count. Commercial features stay on the roadmap but are built only after the core is stable.

## Development approach

Milestone-based, with no calendar deadlines. A milestone is complete when its exit criteria pass and its manual verification is recorded. Priorities, in order:

1. Product quality and user experience
2. Reliability and performance
3. Security and privacy
4. Maintainability, with minimal complexity and no speculative abstractions

Nothing is built as a temporary shortcut to be rewritten later.

## Scope and priorities

**Core product (P0)**

| Deliverable | Acceptance |
|---|---|
| Local camera playground | Camera permission and errors handled; mirrored local preview; stop releases all media, workers and render loops. |
| Ghost Transformation | Held victory gesture toggles a face-anchored supernatural effect; UI control returns to neutral; tracking loss hides the effect gracefully. |
| Spell effect (Fireball + Shield) | Open palm summons, fist charges, reopened palm releases. Cooldown and cancellation prevent repeated casts. Shield defends. Manual fallback buttons for every gesture. |
| Tester authentication | Pre-created email/password accounts via Better Auth; public signup disabled; guests have local preview only. Introduced before networked matchmaking. |
| Random chat | Two consenting adult testers match, talk, skip, disconnect and requeue. No private rooms. The restricted tester queue is isolated from any public queue. |
| Shared AR | A cast crosses from the sender's tile to the receiver's tile. Receiver can shield. Receiver decides the cosmetic hit/blocked outcome; the sender plays what the receiver reports. Remote effects are rendered locally. |
| Waiting lobby | Local preview and practice while waiting. No relay traffic until a connection exists. |
| Basic safety | Adult self-attestation (not age verification), report/block (metadata only), mute, camera off, disconnect, AR consent with instant revoke, WebSocket Origin check, authentication, message validation, rate limits. |
| Responsive UI | Desktop side-by-side, mobile stacked. Explicit states, visible controls, documented setup, reproducible two-device test procedure. |

**Roadmap (after the core is stable)**

| Priority | Deliverable | Notes |
|---|---|---|
| P1 | Google OAuth | Normal accounts. Google login is not proof of age or gender. |
| P1 | Shared AR and face effects | Expand the effect collection after validating the core interactions. |
| P1 | Spell Duel and mini-games | Optional mutually accepted games on the chat screen; start with Spell Duel, with round score and reset. |
| P2 | Social connections | Profiles, following, friends, and direct messaging. Design consent, blocking, report handling and abuse prevention before rollout. |
| P2 | Free / Plus | Free: random chat and core effects. Plus: country, gender and interest preferences, extra effects. Preferences apply only when enough users exist; no promise of instant matching. Gender is self-declared and not verified; needs a privacy and safety review before launch. |
| P2 | PayPal | Subscription flow (not one-time Orders), server-verified entitlements, authenticated idempotent webhooks. Sandbox first. No live payments before provider approval and safety requirements are met. |
| P2 | Moderation improvements | Build on the existing closed-beta admin dashboard, tester management and report handling. Public launch requires a separate trust and safety review. |

Not planned: private rooms, marketplace, virtual currency, ads, native apps, custom ML, microservices.

## User flow

1. Landing page explains the product.
2. Guest preview: grant camera permission, practice effects. No microphone needed.
3. Sign in with a pre-created tester account. Accept adult self-attestation and AR consent terms. Credentials are provided privately. No auth bypass in deployed builds; use a local test harness for development.
4. Start search. Preview effects while waiting. Match only eligible, unblocked users in the same queue. Show progress or a retry path.
5. Chat with video and audio. Both users opt into shared AR. Controls: effect picker, gesture hint, Next, Stop, mute, camera, report/block. Next cancels the session and requeues. Report/block removes the pair and prevents rematching.
6. On disconnect or revoked consent, clear effects, game events and stale peer/session state. Stop the camera on exit.

## Interaction design

**Effect selection.** One effect is active at a time, chosen in the effect picker (Ghost or Spell). Gesture handlers run only for the active effect, so they cannot conflict.

**Ghost.** Held victory gesture toggles the face-anchored effect. A UI control always returns to neutral.

**Spell.** One effect containing Fireball and Shield. Fireball uses a finite state machine: idle, summoned, charging, released, cooldown. Provisional gestures: open palm summons, fist charges, reopened palm releases. Lateral flick is an optional extra release, not required, because low tracking cadence can miss fast motion. Release never depends on forward depth. The Shield gesture is defined and tuned in M1 with real cameras; a button always works. All gesture bindings are provisional until tuned on real devices.

**Shared AR.** Clients exchange normalized coordinates and unique spell IDs over a versioned, validated DataChannel protocol. The caster sends `cast`; the receiver decides `hit` or `blocked` from its own shield state and replies; the caster renders that result. Outcomes are cosmetic. No claims of physical accuracy or depth. Events use relative time, not synchronized clocks. Stale, duplicate and unauthorized events are ignored. Both users must opt in; consent can be revoked at any moment.

**Video path.** Each client composites camera plus effects into a canvas and sends `canvas.captureStream()` video, with microphone audio added as a separate track. The local preview is mirrored; the transmitted stream is not. Known risk: browsers can freeze canvas capture when the tab is backgrounded. Show a clear state if this happens.

## UI direction

English. Mobile-first, modern dark with restrained supernatural accents, color tokens for later themes. Design for video readability. Reduced-motion support and accessible controls. Views: landing, login, combined lobby/chat, settings and restricted admin; pricing comes later. Always show camera and mic status, connection status, effect picker, gesture hint, Start/Next/Stop, report/block. No public access-code field. Do not copy competitor assets or design.

## Commercial model (hypotheses, not validated)

Free and Plus (illustrative $4.99/month). Shared AR and optional games are engagement hypotheses; premium subscriptions, matchmaking preferences and exclusive AR effects are monetization experiments. No pay-to-win, no ads, no marketplace in the initial product. Roadmap items stay in the product plan and are built after the core is stable.

## Technical goals

- Local-first inference and rendering. No GPU backend or paid AI inference.
- Targets (measure, never claim unmeasured results): 480p camera, 30 FPS render, tracking at 15 Hz minimum and 30 Hz hand tracking where the device allows. Adaptive degradation order: tracking cadence, then render resolution, then effect quality.
- Run only the tracking models the active effect needs. Face and hand run together if an effect requires both.
- Start MediaPipe on the main thread, record timings, then run a Web Worker compatibility spike. Move to a worker only if measurements justify it. Self-host the WASM and model files.
- Single repository. Development on local Node.js. The closed beta is deployed on Render with persistent storage. Keep provider-specific code out of core logic.
- Connectivity: P2P + STUN for local development. TURN fallback is required for connections across networks; it is configured and controlled by the backend with short-lived credentials. If the user requests privacy mode (relay only) and relay is unavailable, fail with a clear message; never silently expose peer IP addresses.
- Browser support: desktop Chrome and Android Chrome are primary. iOS Safari is best-effort until verified. Camera access requires HTTPS outside localhost. Mobile testing uses an HTTPS tunnel to the web dev server only; do not expose the API or other sensitive dev endpoints, and restrict allowed hosts.
- Collect aggregate timing and connection metrics only. Never log raw media, credentials, landmarks or unnecessary IP addresses. No video recording and no automatic screenshots.

## Milestones and exit criteria

- **M1 Local playground.** Ghost and Spell work reliably on desktop Chrome and are usable on Android Chrome. Permission denied, no hand/face and camera stop handled. No orphan workers or animation loops. Actual FPS and inference timings recorded. Worker spike result documented.
- **M2 Two-browser random match.** Tester login works first. Both clients connect; cancel, skip, reconnect and simultaneous matchmaking work. No stale SDP or ICE accepted from old matches. WebSocket Origin check, auth, validation and rate limits in place. TURN works across networks.
- **M3 Shared AR.** Explicit opt-in. One cast per gesture. Bounded validated events. Shield and revoke work. Tested laptop + phone on different networks over HTTPS.
- **M4 Closed beta readiness.** UI polish, deployment with persistent storage, tester accounts and revocation, failure paths, setup and operations documentation, dependency and license audit, privacy notice.
- **Roadmap milestones.** P1 and P2 items, each with its own spec and exit criteria, after M4.

**Before any public launch** (separate trust and safety review): real age assurance for target markets, live-video moderation, report triage and appeals, retention and deletion policy, privacy policy including IP exposure, abuse controls, regional legal review, payment provider approval, load and cost testing, accessibility review. Tester credentials expire, sessions are revocable, tester accounts have no admin or payment access.

## Metrics

Time to match, match success rate, time to first frame, session length, repeat use, effect activation success, render and tracking frame rates, remote event latency, reports per session, relay egress and cost per chat hour. Paid conversion only after billing exists. No fabricated measurements.

## Documentation and licensing

Keep `.kiro/` in source control without secrets. Choose a license deliberately before the repository is shared. Attribute third-party assets and models. Document actual results honestly and do not claim unfinished features work.
