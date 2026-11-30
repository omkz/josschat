# Implementation Plan: M3.2 Secret Gesture Combo

## Overview

Five groups, following the design's Task Grouping: reducer and engine gating, the `throwFireball` send result, orchestrator Gesture_Mode, Home wiring with the Gesture_Tracking_Setting, then docs and one final verification run. All paths are under `apps/web/src` unless noted. Each task runs only the test files it adds or changes (`pnpm --filter @josschat/web exec vitest run <files>`). The full suites, type check and build run once, in task 5.3.

## Tasks

- [x] 1. Reducer and engine gating
  - [x] 1.1 Add the combo timing profile to the Fireball reducer
    - In `engines/effects/fireball.ts`: add `FireballTiming`, `M1_FIREBALL_TIMING`, the provisional `COMBO` constants and `COMBO_FIREBALL_TIMING`; add a `timing` parameter (default `M1_FIREBALL_TIMING`) to `reduceFireball` and `findFireballTransition`; make `cooldownElapsed` read `timing.cooldownMs`
    - Add the rows `summoned.timeout`, `charging.timeout` and `charging.release.early` (before `charging.release.gesture`) with gesture-only guards, as in the design table
    - Deadline first: when `summonTimeoutMs` or `chargeTimeoutMs` is finite, apply an expired timeout before evaluating any other action, so a gesture event arriving after the 2000 ms or 4000 ms deadline resets the combo and does not advance it (a late Fist does not start charging, a late Open_Palm does not release). Under `M1_FIREBALL_TIMING` no new path can apply
    - `FireballContext` stays unchanged
    - _Requirements: 2.3, 2.4, 5.2, 5.3, 5.4, 5.7, 5.8_
  - [x] 1.2 Gate poses and visuals for the `gesture` effect
    - `engines/gestures/gestureEngine.ts`: `activeEffect` accepts `"gesture"`, `EFFECT_POSES.gesture = {openPalm, fist, victory}` (no `shieldPose`), `summonPossible` for `spell` or `gesture`
    - `engines/render/effectVisual.ts`: `RenderEffectId` adds `"gesture"`
    - `engines/render/effects/fireballMotion.ts`: `fireballVisualEnabled` true for `spell` or `gesture`; `engines/render/effects/ghostLogic.ts`: `ghostTransitionTarget` true for `ghost` or `gesture`. The Shield visual is unchanged
    - _Requirements: 1.2, 1.3, 1.7, 2.6_
  - [x] 1.3 Add combo timing tests to `engines/effects/fireball.test.ts`
    - Full combo yields exactly one `charging.release.gesture`; release before 400 ms resets; summon timeout at 2000 ms; charge timeout at 4000 ms; new summon rejected until 1500 ms after the release; M1 timing never applies the new rows
    - Deadline-first regressions: a Fist start delivered after 2000 ms with no tick in between resets to idle and does not enter `charging`; an Open_Palm start delivered after 4000 ms with no tick in between resets to idle and does not enter `released`
    - Run `engines/effects/fireball.test.ts` and the unchanged `engines/effects/fireball.property.test.ts`
    - _Requirements: 2.3, 2.4, 5.2, 5.3, 5.4, 5.8, 8.1, 8.2_

- [x] 2. Send result of `throwFireball`
  - [x] 2.1 Return `boolean` from `throwFireball`
    - `engines/rtc/interaction.ts`: return `true` only on the path that reaches `startOutgoing()`; return `false` on every early return (disposed, outgoing playing, unavailable, not open, buffer full, event id exhausted, send threw)
    - `engines/rtc/chatController.ts`: return `interaction?.throwFireball() ?? false`, and `false` after dispose
    - The Throw_Button handler in `features/chat/HomeView.svelte` ignores the value; the wire format is unchanged
    - _Requirements: 3.1, 3.2, 3.4, 3.7, 3.8_
  - [x] 2.2 Add send-result tests
    - `engines/rtc/interaction.test.ts` and `engines/rtc/chatController.test.ts`: `true` on a send; `false` when unavailable, while an Outgoing_Throw plays, on a send error and after dispose
    - Run only these two files
    - _Requirements: 3.4, 3.7, 8.1_

- [x] 3. Orchestrator Gesture_Mode
  - [x] 3.1 Add Gesture_Mode routing and the release hook
    - `features/playground/orchestrator.ts`: give `routeGestureEvents` the options `{ mode, summonBlocked }` (default keeps today's behavior); in `gesture` mode drop `victory` starts while Fireball is `summoned` or `charging` (still route `victory` ends), drop idle `openPalm` starts when `summonBlocked`, and use `COMBO_FIREBALL_TIMING` for Fireball actions and the per-tick `tick`
    - Add the options `combo?: { release(): boolean; blocked(): boolean }`; compute `summonBlocked` from `combo.blocked()` once per tick; on a `charging` → `released` change in Gesture_Mode call `combo.release()` once, catch a throw as "not sent", store `releaseSent`, and pass `fireball: null` to `buildRenderInput` while `released && releaseSent`; reset `releaseSent` when the state leaves `released`
    - Combo_Reset paths: `resetEffectOnChange` handles `previous === "gesture"` (Fireball `reset`, Ghost `effectDeactivated`); Fireball `reset` on `enterPaused` in Gesture_Mode; new `resetCombo()` method (no-op outside Gesture_Mode)
    - _Requirements: 1.5, 2.1, 2.2, 2.5, 3.1, 3.3, 3.4, 3.5, 4.1, 4.2, 4.3, 5.1, 5.5, 5.6, 6.1, 6.2, 6.3_
  - [x] 3.2 Add the tracking setting, Face_Model warm-up and load gating
    - `features/playground/orchestrator.ts`: option `trackingEnabled?: boolean` (default true), snapshot field `trackingEnabled`, closure flag `faceWarm`
    - Loaded and inference model lists per the design table: hand only until the first Ghost transform in Gesture_Mode; then `faceWarm = true` and `loadModels()` adds face; face inference only while Ghost is transformed
    - One gate for every load path: `loadModels()` returns early when `trackingEnabled` is false, and `start`, `retryTracking` (returns `false` when tracking is off), effect switching, the Ghost face lazy load and a camera restart all go through it. No path loads or starts a model while tracking is off
    - `setTrackingEnabled(enabled)`: no-op when unchanged or disposed; on `false` increment `loadGeneration`, `cancelPendingLoads()`, `setActiveModels([])`, clear `faceWarm` and gesture state, Fireball `reset` and Ghost reset to neutral in Gesture_Mode; on `true` call `loadModels()` only with a running or paused loop and no tracking failure
    - Increment `loadGeneration` and cancel pending loads on every exit path (tracking off, effect change away from Gesture_Mode, `stop`, `dispose`); clear `faceWarm` on `stop`, tracking off and leaving Gesture_Mode
    - _Requirements: 4.4, 4.5, 4.6, 4.7, 4.8, 6.3, 6.4, 6.5, 7.2, 7.4, 7.7, 7.8, 7.9_
  - [x] 3.3 Add orchestrator tests to `features/playground/orchestrator.test.ts`
    - A combo calls `combo.release` once; a `true` result passes `fireball: null` during `released`, a `false` result keeps the projectile
    - Victory ignored mid-combo; Combo_Reset on hand loss and on `resetCombo`; `summonBlocked` drops a summon
    - Face_Model loads on the first Ghost activation, stays loaded while Ghost is neutral, with no face inference then; a face load resolving after `setTrackingEnabled(false)` leaves no model loaded and the late task is closed
    - Tracking off: `setActiveModels([])` runs and no inference happens; with tracking off, `retryTracking`, an effect switch, a Victory toggle and a camera stop/start load nothing; nothing loads before `start`
    - Run only this file
    - _Requirements: 3.3, 3.4, 4.2, 4.4, 4.5, 4.7, 4.8, 5.5, 6.1, 6.2, 7.2, 7.8, 8.1_

- [x] 4. Home wiring and Gesture_Tracking_Setting
  - [x] 4.1 Wire the `gesture` effect through the sessions
    - `features/playground/effects.ts`: `ActiveEffectId` adds `"gesture"` (label "Gestures", description "Use your hands.", `models: ["hand"]`, `gestures: []`); `HOME_EFFECT_IDS = ["gesture", "none", "ghost", "spell"]`; `HOME_DEFAULT_EFFECT = "gesture"`; `EFFECT_IDS` unchanged
    - `features/playground/fallbackAvailability.ts`: `FALLBACK_CONTROLS.gesture = []`; `describeEffectStates("gesture")` → "Gestures on."
    - `features/playground/playgroundSession.ts`, `browserSession.ts`: forward `trackingEnabled`, `combo`, `setTrackingEnabled`, `resetCombo`; visual factories `gesture: [createGhostVisual, createFireballVisual]`
    - `features/chat/lobbySession.ts`: `LobbyPlayground` adds `setTrackingEnabled` and `resetCombo`; options add `trackingEnabled`; Tester_Mode passes the `combo` hook from the chat controller, Guest_Mode passes none
    - `features/chat/homeView.fixture.ts`: add `setTrackingEnabled` and `resetCombo` mocks
    - _Requirements: 1.1, 1.4, 1.6, 3.5, 7.3_
  - [x] 4.2 Add `features/playground/trackingPreference.ts` with its test
    - `defaultGestureTracking(matchMedia?)`: `false` when `(pointer: coarse)` matches, otherwise `true`, including when `matchMedia` is missing
    - `features/playground/trackingPreference.test.ts`: coarse → false, fine → true, missing `matchMedia` → true; run only this file
    - _Requirements: 7.1, 8.1_
  - [x] 4.3 Update `features/chat/HomeView.svelte` and `features/chat/chatText.ts`
    - Initial effect `HOME_DEFAULT_EFFECT`; `trackingEnabled` `$state` from `defaultGestureTracking`, passed on create and restore
    - Secondary_Panel switch (`role="switch"`, `aria-checked`, label "Gesture tracking") calling `setTrackingEnabled`, in Tester_Mode and Guest_Mode
    - "Gesture tracking unavailable" when `loop.models === "error"` or `loop.error?.component === "tracking"`; Match, Remote_Video and Throw_Button unaffected
    - `$effect` on `ui.media.matchId` and `ui.kind` calling `lobby.playground.resetCombo()`
    - Texts in `chatText.ts`; no combo instructions anywhere
    - _Requirements: 1.1, 1.6, 6.2, 7.1, 7.3, 7.5, 7.6_
  - [x] 4.4 Update `features/chat/homeView.render.test.ts`
    - Change the M2.5 None-default assertion to Gesture_Mode
    - Check the switch default and toggling (`setTrackingEnabled` called), the unavailable text, `resetCombo` called on a Match change, and that no combo instructions render
    - Run only this file
    - _Requirements: 1.1, 1.6, 6.2, 7.1, 7.5, 8.1_

- [x] 5. Docs and final checkpoint
  - [x] 5.1 Create `docs/m3-2-manual-verification.md`
    - Manual procedure for desktop Chrome (primary) and Android Chrome (best effort): Gesture_Mode default, full combo in a Match, early release, both timeouts, cooldown, Victory toggle and mid-combo ignore, Face_Model lazy load, tracking switch defaults and off state, unavailable message, Guest local release
    - Every result row "pending"
    - _Requirements: 8.4_
  - [x] 5.2 Update `docs/m3-1-manual-verification.md` only with reported results
    - Record only results the user or a tester reports from real runs; every other row stays "pending" and is never marked passed. If no results were reported, leave the file unchanged
    - _Requirements: 8.5_
  - [x] 5.3 Final checkpoint: full verification run
    - Run once: `pnpm test` (Vitest suites of `apps/web`, `apps/api`, `packages/shared`), `pnpm typecheck` (includes `svelte-check --fail-on-warnings`) and `pnpm build`
    - Ensure all tests pass, ask the user if questions arise.
    - _Requirements: 8.2, 8.3_

## Notes

- No optional tasks and no new property-based tests (Requirement 8.2). The existing property tests must pass unchanged.
- The deadline-first rule (1.1) and the single load gate (3.2) are the user's two implementation safeguards; their regression tests sit in 1.3 and 3.3.
- Real-device results are never invented; manual rows stay "pending" until reported.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "2.1"] },
    { "id": 1, "tasks": ["1.3", "2.2"] },
    { "id": 2, "tasks": ["3.1"] },
    { "id": 3, "tasks": ["3.2"] },
    { "id": 4, "tasks": ["3.3", "4.1", "4.2"] },
    { "id": 5, "tasks": ["4.3"] },
    { "id": 6, "tasks": ["4.4", "5.1", "5.2"] },
    { "id": 7, "tasks": ["5.3"] }
  ]
}
```
