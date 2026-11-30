# Implementation Plan: M2.5 UI/UX Redesign

## Overview

TypeScript + Svelte 5 in `apps/web`. The work re-skins and re-routes existing M1/M2 code: `Lobby.svelte` becomes `HomeView.svelte` and `Chat.svelte` becomes `Home.svelte`, and `ChatControls.svelte`, `RemoteVideo.svelte`, `AttestationGate.svelte`, `Login.svelte` and `tokens.css` are reused. Do not change `packages/shared`, `engines/rtc/peerConnection.ts` (the `107b79c` Answerer fix), the signaling protocol, auth, or the cleanup order (chat controller first, then the Playground session). Update existing tests only where they assert the replaced landing page, lobby layout, `/chat` entry or default effect.

## Tasks

- [x] 1. Add the `none` effect
  - In `features/playground/effects.ts`, widen `ActiveEffectId` to `'none' | 'ghost' | 'spell'`. Add a `none` definition with `models: []` and `gestures: []`, and add `none` entries to every exhaustive `Record<ActiveEffectId, …>` (models, fallback controls, visual factories, labels, tracking subject, gesture hints) and to `effectVisuals.ts` if it needs one.
  - Add `HOME_EFFECT_IDS = ['none', 'ghost', 'spell']`. Keep `DEFAULT_ACTIVE_EFFECT = 'spell'` and the Playground list `['ghost', 'spell']`.
  - In `features/playground/orchestrator.ts`, map `none → null` at the Gesture_Engine input and at `renderInput.activeEffect`. Make no other engine changes.
  - Extend the existing `effectSelection.test.ts` and `orchestrator.test.ts` with minimal cases: selecting `none` loads no model and passes `null` to the engines. Ghost, Spell and the Playground default must still pass unchanged.
  - _Requirements: 8.2, 8.4, 8.5, 8.8, 11.1, 11.2_

- [x] 2. Brand_Header, tokens and Login branding
  - Create `shared/components/BrandHeader.svelte` with the JossChat wordmark and a slot for the Connection_Status. Apply the safe-area inset at the top.
  - Add only the layout tokens the layout needs to `shared/styles/tokens.css`, such as stage gap, panel border, panel background and control-bar height. Keep `tokens.contrast.test.ts` passing.
  - In `features/auth/Login.svelte`, add the Brand_Header and a link to `/`, and make `onSignedIn` default to `/`. Keep messages and behavior unchanged. Update `Login.render.test.ts` only for the new default target.
  - _Requirements: 1.6, 9.1, 9.2, 9.4, 9.5, 10.2_

- [x] 3. Re-skin Lobby into HomeView (Tester_Mode)
  - Rename `features/chat/Lobby.svelte` to `HomeView.svelte`, and rename `lobby.render.test.ts` and `lobby.fixture.ts` with it. Keep `createLobbySession`, the lifecycle, pause/resume, Stop behavior and the cleanup order unchanged.
  - Build the layout as a grid of Brand_Header (with the Connection_Status and the search elapsed time), Video_Stage and Control_Bar. Use `100vh` then `100dvh`, apply `env(safe-area-inset-*)` padding, and avoid page scrolling at 360×640 and 640×360. Under `@media (min-aspect-ratio: 1/1)`, show the panels side by side at 50/50 with the Remote_Panel on the left; otherwise stack them with the Remote_Panel on top. Give both panels the same border and placeholder style and use `object-fit: contain`. Mirror only the Local_Panel with CSS.
  - Overlay camera, mic and render errors (one sentence plus retry), the paused notice and the "Tap to play" control from `RemoteVideo.svelte` on the affected panel. Keep the polite and assertive live regions. Add one `h1`, which may be visually hidden, that can receive focus.
  - Re-present `ChatControls.svelte` as the Control_Bar: mic and camera icon buttons with `aria-pressed` and state names, a dominant Start/Next button, and labelled Stop/Report/Block buttons that use `aria-disabled` and stay in the tab order. Show "Reconnect here" in the Primary_Action slot when the chat is replaced. Make every target at least `--target-min`. Render the report and block steps as a strip above the bar. Keep the `controlsFor` rules and the controller calls unchanged.
  - Add the Secondary_Panel (a bottom sheet in portrait, a right side panel in landscape) that never covers the header or the Control_Bar. Add a toggle with `aria-expanded`, move focus in on open, and return focus to the toggle on ✕ or Escape. The panel holds Privacy_Mode (existing hint and rule), email and sign-out, the M2 camera/mic/outgoing-video status lines, and an "Effects (testing)" section that reuses `EffectPicker`, `GestureHint` and `FallbackControls` with `HOME_EFFECT_IDS`.
  - Start the Home_Effect on `none` and keep it only in component state. Switch effects through the existing `selectEffect`/`setActiveEffect` path without renegotiation. Show no picker outside the panel.
  - Update the renamed `lobby.render.test.ts` only where it asserts the old layout, labels or the default effect.
  - _Requirements: 4.1–4.8, 5.1–5.7, 6.1–6.5, 7.1–7.7, 8.1, 8.3–8.7, 9.3, 9.4, 10.1–10.4, 11.4–11.6_

- [x] 4. Guest_Mode and Home.svelte with the attestation order
  - Add a `mode: 'guest' | 'tester'` prop to `HomeView.svelte`. In guest mode, build only a Playground session with the `none` effect, the same way `Playground.svelte` does. Never build the chat controller, socket, peer connection or audio request. Show the "Sign in to meet people" Remote_Panel placeholder, make Stop/Report/Block unavailable, hide the tester-only panel sections, and make Start stop the camera and navigate to `/login`.
  - Rename `features/chat/Chat.svelte` to `Home.svelte`. Take `mode`, `me` and an optional `notice` from the entry. In guest mode, render `HomeView` directly. Show the `session-unavailable` notice ("Sign-in status unavailable") with a Retry control that re-runs `getMe`. In tester mode, keep the existing `attested` decision: render `AttestationGate` full page with the Brand_Header and initialise nothing, then show `HomeView` idle after confirmation and focus its heading. Keep the attestation request unchanged. Update `attestationGate.render.test.ts` only where it asserts the old wrapper.
  - Add the guest isolation render test: in guest mode the injected lobby-session factory is never called and no audio `getUserMedia` happens.
  - Add the attestation order render test: the gate shows and no engine or socket is built, and after confirmation the idle Home_View appears with the heading focused.
  - Add the None default render test: the Home_Effect is `none` on load in both modes and no tracking model loads.
  - _Requirements: 1.8, 2.1–2.5, 3.1–3.5, 8.1, 8.2, 11.8_

- [x] 5. Routing, entry and main wiring
  - In `view.ts`, replace `landing` with `home` at `/`, make `home` an auth view, and map `/chat` and unknown pathnames to `home`. Keep `/playground` and `/login`.
  - In `entry.ts`, add the `home` branch from the design (`ok` → tester, `unauthenticated` → guest, `network-error`/`unexpected-response` → guest with `session-unavailable`), and send `/login` with a valid session to `home` with `replacePath: '/'`.
  - In `main.ts`, mount `Home.svelte` for `home` and call `history.replaceState(null, '', '/')` for `/chat` and for `/login` with a session. Drop the `Landing` import. Leave Playground mounting unchanged.
  - Delete `features/landing/Landing.svelte`. Delete `features/auth/AuthUnavailable.svelte` if nothing references it any more, and adjust `authViews.render.test.ts` to match.
  - Update `view.test.ts` and `entry.test.ts` as the routing test: `/` → home, `/chat` → home via replace, unknown → home, `/playground` unchanged, `/login` with a session → `/`, sign-in → `/`, session-read failure → guest with notice.
  - _Requirements: 1.1–1.8, 11.7, 11.8_

- [-] 6. Final checkpoint: full verification and manual checklist
  - Run once: `pnpm --filter @josschat/web test` and `pnpm --filter @josschat/api test` (both `vitest run`), `pnpm typecheck`, and `pnpm build`. Fix regressions without weakening tests. Confirm that `peerConnection.test.ts` passes and that `engines/` and `packages/shared` show no changes beyond task 1 (`git diff --stat`).
  - Write `docs/m2-5-manual-verification.md` with steps for desktop Chrome and Android Chrome: both split orientations (resizing and rotation), safe areas and no scrolling at 360×640 and 640×360, a full two-device Match (Start, Next, Stop, Report, Block, mute and camera-off seen remotely), switching effects between None, Ghost and Spell during a Match, opening and closing the Secondary_Panel with Escape and focus return, and the guest preview followed by Start → `/login`. Record the automated results, and list the manual results separately as pending.
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 11.3, 11.7, 11.9_

## Notes

- No optional tasks, no property-based tests and no intermediate checkpoints, by request.
- The four new tests (routing, guest isolation, attestation order, None default) are folded into tasks 4 and 5.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1", "2"] },
    { "id": 1, "tasks": ["3"] },
    { "id": 2, "tasks": ["4"] },
    { "id": 3, "tasks": ["5"] },
    { "id": 4, "tasks": ["6"] }
  ]
}
```
