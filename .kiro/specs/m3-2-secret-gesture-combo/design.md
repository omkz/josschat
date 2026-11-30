# Design Document

## Overview

M3.2 adds a `gesture` Home_Effect (Gesture_Mode) that runs the Fireball_Combo and the Ghost_Toggle on one hand-tracking pipeline. It is built from parts that already exist:

- The M1 Fireball reducer (`engines/effects/fireball.ts`) gains an optional timing profile. With the default M1 profile it behaves exactly as today; with the combo profile it adds the step timeouts, the Minimum_Charge and the Combo_Cooldown. This reducer, run with the combo profile, is the Combo_Recognizer.
- The playground orchestrator (`features/playground/orchestrator.ts`) routes Gesture_Mode events, decides which models are loaded and which run inference, calls a release hook on a Combo_Release, and hides the in-canvas projectile only when the hook reports a sent throw.
- `throwFireball()` returns `boolean` instead of `void`.
- The Home_View gets a Gesture_Tracking_Setting switch whose default depends on `(pointer: coarse)`.

There is no new class, event bus, worker, ML model or protocol change. `packages/shared/src/interaction.ts` is unchanged.

## Architecture

```mermaid
flowchart LR
  Cam[Camera start by user] --> Orc
  subgraph Orc[orchestrator tick - closure state, not reactive]
    Sch[frameScheduler<br/>inference models] --> GE[stepGestures<br/>activeEffect = gesture]
    GE --> Route[routeGestureEvents<br/>mode = gesture]
    Route --> FB[reduceFireball<br/>COMBO_FIREBALL_TIMING]
    Route --> GH[reduceGhost]
    FB -- charging to released --> Hook{combo.release}
    Hook -- true --> Sup[hide in-canvas projectile]
    Hook -- false --> Loc[Local_Release_Visual]
    GH -- first transform --> Face[load Face_Model, keep warm]
  end
  Hook --> CC[chatController.throwFireball: boolean]
  CC --> IC[interaction.throwFireball: boolean]
  IC --> DC[(Interaction_Channel<br/>unchanged M3.1 event)]
  Orc --> Snap[snapshot: state names only] --> HV[HomeView.svelte]
  HV -- setTrackingEnabled / resetCombo --> Orc
```

### Model loading and inference

The orchestrator derives two model lists from closure state: `trackingEnabled`, `faceWarm` and the Ghost state.

| Situation | Loaded (`setActiveModels`) | Inference (scheduler `models`) |
|---|---|---|
| Camera not started (any setting) | none (existing: load happens in `start`) | none |
| Tracking setting off | none | none |
| Gesture_Mode, `faceWarm = false` | hand | hand |
| Gesture_Mode, `faceWarm = true`, Ghost neutral | face, hand | hand |
| Gesture_Mode, Ghost transformed | face, hand | face, hand |
| none / ghost / spell | unchanged `EFFECT_MODELS` | unchanged |

- `faceWarm` turns true when routing moves Ghost from neutral to transformed in Gesture_Mode. The orchestrator then calls the existing `loadModels()`, which keeps the hand model and adds the face model.
- `faceWarm` turns false on `stop()`, on `setTrackingEnabled(false)` and when Gesture_Mode is left. The next `setActiveModels` call then releases the face model.
- **Stale loads.** No new mechanism is needed. Two guards already exist. `trackingEngine.setActiveModels` invalidates its request token on each call and closes a task instance that resolves for a superseded token (`loadModel` → `closeQuietly`). The orchestrator ignores a resolution whose `loadGeneration` is old. M3.2 makes sure each new exit path (tracking off, effect change away from Gesture_Mode, camera stop, dispose) increments `loadGeneration` and calls `cancelPendingLoads()` and then `setActiveModels([])` or the reduced list. A regression test covers a face load that resolves after tracking was turned off. All load paths (`start`, `retryTracking`, effect switch, Ghost face lazy load, camera restart) go through one `loadModels()` that returns early when `trackingEnabled` is false.

### Combo timing in the existing reducer

`reduceFireball(context, action, timing = M1_FIREBALL_TIMING)`:

```ts
export interface FireballTiming {
  readonly summonTimeoutMs: number;   // M1: Infinity
  readonly chargeTimeoutMs: number;   // M1: Infinity
  readonly minChargeMs: number;       // M1: 0 (guard disabled)
  readonly cooldownMs: number;        // M1: FIREBALL.COOLDOWN_MS (500)
}
export const COMBO = {                // PROVISIONAL, tuned on real devices
  SUMMON_TIMEOUT_MS: 2000,
  CHARGE_TIMEOUT_MS: 4000,
  MIN_CHARGE_MS: 400,
  COOLDOWN_MS: 1500,                  // measured from the Combo_Release
} as const;
export const COMBO_FIREBALL_TIMING: FireballTiming = {
  summonTimeoutMs: COMBO.SUMMON_TIMEOUT_MS,
  chargeTimeoutMs: COMBO.CHARGE_TIMEOUT_MS,
  minChargeMs: COMBO.MIN_CHARGE_MS,
  // released lasts FLIGHT_DURATION_MS, then cooldown: 600 + 900 = 1500 ms after release.
  cooldownMs: COMBO.COOLDOWN_MS - FIREBALL.FLIGHT_DURATION_MS,
};
```

New table rows. All of them use gesture-only guards, so Manual_Sequences and takeovers are unaffected:

| id | from | trigger | guard | to |
|---|---|---|---|---|
| `summoned.timeout` | summoned | tick | `gesture` and `now − enteredAt ≥ summonTimeoutMs` | idle (clear) |
| `charging.timeout` | charging | tick | `gesture` and `now − enteredAt ≥ chargeTimeoutMs` | idle (clear) |
| `charging.release.early` (placed before `charging.release.gesture`) | charging | `gesture.openPalm.start` | `lockedHand` and `minChargeMs > 0` and `now − enteredAt < minChargeMs` | idle (clear) |

Deadline first: with finite timeouts, `reduceFireball` applies an expired `summoned.timeout` / `charging.timeout` before evaluating any other action, so a late Fist or Open_Palm resets the combo and never advances it.

`cooldownElapsed` reads `timing.cooldownMs`. Under `M1_FIREBALL_TIMING` none of the new guards can pass, so the M1 reference-model property test (`fireball.property.test.ts`) and the example tests pass unchanged (Requirement 8.2). `enteredAt` already marks the summon and charge times, so the timeouts and the Minimum_Charge need no new context fields. `FireballContext` keeps its four fields.

### Release path

1. In the tick, the orchestrator compares the Fireball state before and after `routeGestureEvents`. If the state went from `charging` to `released` in Gesture_Mode, it calls `combo.release()` once. That call is synchronous and wraps `chatController.throwFireball()`.
2. The orchestrator stores the result in the closure flag `releaseSent`. While `fireball.state === "released" && releaseSent`, `buildRenderInput` passes `fireball: null`. The Fireball visual then clears in that frame (`fireballVisualEnabled` is false), so the only travelling Fireball is the M3.1 Cross_Screen_Animation. When `release()` returns false, or no hook exists (Guest_Mode), the M1 projectile plays. `releaseSent` resets when the state leaves `released`.
3. `throwFireball()` keeps no queue. A false result means the throw is lost (Requirement 3.4).

`interaction.throwFireball()` returns `true` only on the path that reaches `startOutgoing()`. Every early return gives `false`: disposed, outgoing playing, unavailable, not open, buffer full, event id exhausted, or send threw. `chatController.throwFireball()` returns `interaction?.throwFireball() ?? false` and returns `false` after dispose. The Throw_Button handler in `HomeView.svelte` ignores the value.

### Routing rules in Gesture_Mode

`routeGestureEvents` gains a final options parameter `{ mode: "default" | "gesture"; summonBlocked: boolean }`. It stays pure, and the default keeps today's behavior.

- `victory` **start** is dropped while Fireball is `summoned` or `charging` (Requirement 4.2). `victory` **end** is still routed so the Ghost release latch stays consistent.
- An idle `openPalm` start is dropped when `summonBlocked` is set. The orchestrator computes `summonBlocked` once per tick from `combo.blocked()` (Outgoing_Throw playing, Requirement 5.5).
- `shieldPose` events cannot occur, because `EFFECT_POSES.gesture` excludes them (Requirement 1.3).
- Fireball actions use `COMBO_FIREBALL_TIMING`. The per-tick `tick` action runs for `spell` (M1 timing) and `gesture` (combo timing).

### Combo_Reset triggers

| Trigger | Mechanism |
|---|---|
| Locked_Hand lost | existing `hand-lost` → `handLost` row |
| Effect switch | `resetEffectOnChange` also handles `previous === "gesture"`: Fireball `reset` and Ghost `effectDeactivated` |
| Camera stop | existing `stop()` → `resetEffects` |
| Paused_State | existing resume flush ends tracked hands (`handLost`). The orchestrator also sends a Fireball `reset` in Gesture_Mode on `enterPaused` |
| Tracking setting off | `setTrackingEnabled(false)`: Fireball `reset`, Ghost reset to neutral in Gesture_Mode, gesture state cleared |
| Match end, Next, Stop, new Match | `HomeView.svelte` `$effect` on `ui.media.matchId` and `ui.kind` → `lobby.playground.resetCombo()` |

## Components and Interfaces

Files to modify (all under `apps/web/src` unless noted):

| File | Change |
|---|---|
| `engines/effects/fireball.ts` | `FireballTiming`, `M1_FIREBALL_TIMING`, `COMBO`, `COMBO_FIREBALL_TIMING`, the three rows above, a `timing` parameter on `reduceFireball` / `findFireballTransition` |
| `engines/gestures/gestureEngine.ts` | `activeEffect` accepts `"gesture"`; `EFFECT_POSES.gesture = {openPalm, fist, victory}`; `summonPossible` for `spell` or `gesture` |
| `engines/render/effectVisual.ts` | `RenderEffectId` adds `"gesture"` |
| `engines/render/effects/fireballMotion.ts`, `ghostLogic.ts` | `fireballVisualEnabled` true for `spell` or `gesture`; `ghostTransitionTarget` true for `ghost` or `gesture`. The Shield visual is unchanged |
| `engines/rtc/interaction.ts`, `engines/rtc/chatController.ts` | `throwFireball(): boolean` |
| `features/playground/effects.ts` | `ActiveEffectId` adds `"gesture"` (label "Gestures", description "Use your hands.", `models: ["hand"]`, `gestures: []` so no hint); `HOME_EFFECT_IDS = ["gesture", "none", "ghost", "spell"]`; `HOME_DEFAULT_EFFECT = "gesture"`. `EFFECT_IDS` (M1 Playground) unchanged |
| `features/playground/fallbackAvailability.ts` | `FALLBACK_CONTROLS.gesture = []`; `describeEffectStates("gesture")` → "Gestures on." (no instructions) |
| `features/playground/orchestrator.ts` | Options `trackingEnabled?: boolean` (default true) and `combo?: { release(): boolean; blocked(): boolean }`; methods `setTrackingEnabled(enabled)` and `resetCombo()`; snapshot field `trackingEnabled`; `faceWarm`, `releaseSent`, model and inference lists, routing options, reset paths |
| `features/playground/playgroundSession.ts`, `browserSession.ts` | Forward the new options and methods; visual factories `gesture: [createGhostVisual, createFireballVisual]` |
| `features/chat/lobbySession.ts` | `LobbyPlayground` adds `setTrackingEnabled` and `resetCombo`; options add `trackingEnabled`; Tester_Mode passes `combo = { release: () => controller.throwFireball(), blocked: () => controller.snapshot.interaction.outgoing !== null }` (the controller is assigned before any frame runs); Guest_Mode passes no hook |
| `features/chat/HomeView.svelte` | Initial effect `HOME_DEFAULT_EFFECT`; `trackingEnabled` `$state` initialized from `defaultGestureTracking`; an accessible switch in the Secondary_Panel (`role="switch"`, `aria-checked`, label "Gesture tracking"); "Gesture tracking unavailable" when `loop.models === "error"` or `loop.error?.component === "tracking"`; the match-change `resetCombo` effect; restore passes the current setting |
| `features/chat/chatText.ts` | The switch label and the unavailable text |

New files:

- `features/playground/trackingPreference.ts`: `defaultGestureTracking(matchMedia?: (query: string) => { matches: boolean }): boolean`. It returns `false` when `(pointer: coarse)` matches and `true` otherwise, including when `matchMedia` is missing. It is a feature query, not UA sniffing. Touch laptops with a fine primary pointer count as Desktop_Device.
- `docs/m3-2-manual-verification.md`: the manual procedure, every result "pending".

Orchestrator additions:

```ts
setTrackingEnabled(enabled: boolean): void; // no-op when unchanged or disposed; loads only with a camera loop
resetCombo(): void;                          // Fireball reset in Gesture_Mode; no-op otherwise
```

`setTrackingEnabled(true)` with no camera loop (`idle`) loads nothing; `start()` loads the models later (Requirement 7.8). With a running or paused loop it calls `loadModels()` unless tracking has failed.

## Data Models

- `FireballContext`: unchanged.
- `FireballTiming`, `COMBO`: see above.
- `OrchestratorSnapshot.trackingEnabled: boolean`. It changes only on `setTrackingEnabled`.
- Orchestrator closure (not reactive): `trackingEnabled`, `faceWarm`, `releaseSent`, `combo` hooks.
- Fireball_Throw wire format: unchanged M3.1 `{ v, type: "fireball-throw", matchId, eventId }`.
- Svelte state: `trackingEnabled` (boolean) plus the existing snapshot mirror. Landmarks, combo timing and per-frame data stay in the orchestrator closure (Requirement 6.5).

## Error Handling

- **Model load failure**: existing `models: "error"` and `failedModels`. The Home_View shows "Gesture tracking unavailable" and the existing retry. Chat, Remote_Video, Outgoing_Video_Track and Throw_Button do not depend on tracking.
- **Tracking stage throw**: existing `enterTrackingFailed`. Gesture-driven sequences end through hand loss, so no stale combo can fire later.
- **Stale model load**: discarded by the Tracking_Engine token, which closes the task, and by the orchestrator `loadGeneration`.
- **Send failure** (`throwFireball` returns false): local-only release, no retry or queue. M3.1 hints still show send errors.
- **`combo.release()` throws**: the orchestrator catches the error, treats it as not sent and plays the local release. The tick does not fail.
- **No `matchMedia`**: default on (Desktop_Device).

## Testing Strategy

Property-based tests do not fit this feature's new logic: it is a few timed transitions and wiring choices, and the M1 reducer already has a model-based property test that must keep passing unchanged. So M3.2 adds no new property tests (Requirement 8.2), and this design has no Correctness Properties section. Example-based Vitest regression tests, kept minimal:

- `engines/effects/fireball.test.ts` (combo timing):
  - a full combo produces exactly one `charging.release.gesture`;
  - a release before 400 ms resets;
  - a summon timeout at 2000 ms;
  - a charge timeout at 4000 ms;
  - a new summon is rejected until 1500 ms after the release;
  - M1 timing never applies the new rows.
- `engines/rtc/interaction.test.ts` and `chatController.test.ts`: `throwFireball` returns true on a send; it returns false when unavailable, while an Outgoing_Throw plays, on a send error and after dispose.
- `features/playground/orchestrator.test.ts`:
  - a combo calls `combo.release` once;
  - a true result passes `fireball: null` to the render input during `released`, and a false result keeps the projectile;
  - Victory is ignored mid-combo;
  - Combo_Reset on hand loss and on `resetCombo`;
  - `summonBlocked` drops a summon;
  - the Face_Model loads on the first Ghost activation, stays loaded while Ghost is neutral, and runs no face inference then;
  - a face load that resolves after `setTrackingEnabled(false)` leaves no model loaded;
  - with tracking off, `setActiveModels([])` runs and no inference happens;
  - nothing loads before `start`.
- `features/playground/trackingPreference.test.ts`: coarse → false, fine → true, missing `matchMedia` → true.
- `features/chat/homeView.render.test.ts`: update the M2.5 None-default assertion to Gesture_Mode; check the switch's default and toggling; the unavailable text; no combo instructions are rendered.

Full verification runs once at the final checkpoint: the Vitest suites of `apps/web`, `apps/api` and `packages/shared`, the `apps/web` type check and the production build. Real-device checks (desktop Chrome primary, Android Chrome best effort) go in `docs/m3-2-manual-verification.md` with every row "pending" until a real run. `docs/m3-1-manual-verification.md` is changed only with results the user or a tester reports from real runs.

## Task Grouping

1. **Reducer and engine gating**: combo timing profile and rows in `fireball.ts`, the `gesture` effect in `gestureEngine.ts`, `effectVisual.ts`, `fireballMotion.ts` and `ghostLogic.ts`, plus the reducer tests.
2. **Send result**: `throwFireball(): boolean` in `interaction.ts` and `chatController.ts`, plus tests. The Throw_Button is unchanged.
3. **Orchestrator Gesture_Mode**: routing options, release hook and projectile suppression, Face_Model warm/inference lists, `setTrackingEnabled`, `resetCombo`, reset paths and the stale-load guard, plus orchestrator tests.
4. **Home wiring and setting**: `effects.ts`, `fallbackAvailability.ts`, the session factories, `lobbySession.ts`, `trackingPreference.ts`, `HomeView.svelte` (switch, unavailable text, match-change reset, Gesture_Mode default) and `chatText.ts`, plus the render-test updates.
5. **Docs and final checkpoint**: `docs/m3-2-manual-verification.md` (all "pending"), then the single full test, type-check and build run.
