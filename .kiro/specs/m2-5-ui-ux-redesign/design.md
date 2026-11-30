# Design Document

## Overview

M2.5 changes presentation and routing over the existing M1/M2 code. The Lobby_Chat_View becomes the Home_View at `/` and the landing view is removed. One screen serves guests (local preview only) and testers (matchmaking and chat). WebRTC, signaling and auth stay unchanged. The only engine-adjacent change is a `none` effect, so calls start on the plain camera with no tracking model running.

Reuse `Chat.svelte`, `Lobby.svelte`, `AttestationGate.svelte`, `ChatControls.svelte`, `RemoteVideo.svelte`, `Login.svelte`, the Playground session, the chat controller and `shared/styles/tokens.css`. Add no framework or new abstraction. Preserve the Answerer fix from commit `107b79c` and the M2 lifecycle.

## Architecture

```
main.ts
  resolveView(pathname)        view.ts: '/' = home, '/chat' -> replace '/', unknown -> home,
                               /playground and /login kept
  resolveAuthEntry (entry.ts)  reads the session for '/' and '/login'
        |
        v
  Home.svelte                  (was Chat.svelte) picks the mode from the session result
    ├─ Guest_Mode   -> HomeView.svelte   Playground session only
    ├─ Attestation  -> AttestationGate   full page + Brand_Header, nothing initialised
    └─ Tester_Mode  -> HomeView.svelte   createLobbySession (Playground session + chat controller)
```

Guest isolation is structural. In guest mode `HomeView` builds only a Playground session with the `none` effect, the same way `Playground.svelte` does. The guest path never constructs the chat controller, so no Signaling_Socket, Peer_Connection or microphone request can occur. Tester mode keeps the current `Lobby.svelte` wiring, lifecycle and cleanup order (chat controller first, then the Playground session).

## Components and Interfaces

| File | Change |
| --- | --- |
| `view.ts` | Replace `landing` with `home` (`'/'`), make `home` an auth view, map `/chat` and unknown pathnames to `home`. Keep `/playground` and `/login`. |
| `entry.ts` | Add the `home` branch below. `/login` with a valid session replaces to `/`. Sign-in success navigates to `/`. |
| `main.ts` | Mount `Home.svelte` for `home`. On `/chat`, call `history.replaceState(null, '', '/')` before mount. Drop the `Landing` import. Playground mounting is unchanged. |
| `features/landing/Landing.svelte` | Delete. |
| `features/chat/Chat.svelte` → `Home.svelte` | Keep the `attested` decision. Take `mode` from the entry. Guest renders `HomeView` directly. Tester renders gate → `HomeView`. On confirm, focus the Home_View heading. |
| `features/chat/Lobby.svelte` → `HomeView.svelte` | Re-skin to Brand_Header, Video_Stage, Control_Bar and Secondary_Panel. Add a `mode` prop. In guest mode build only the Playground session, and make Start stop the camera and navigate to `/login`. Tester wiring stays as today. |
| `features/chat/ChatControls.svelte` | Same controller calls and `controlsFor` rules, re-presented as the compact Control_Bar. Report and Block steps render in place above the bar without hiding the stage. |
| `features/auth/Login.svelte` | Add the Brand_Header and a link to `/`. `onSignedIn` defaults to `/`. Messages unchanged. |
| `features/auth/AuthUnavailable.svelte` | Remove if nothing else references it. A session-read failure at `/` now renders Guest_Mode with a notice. |
| `shared/components/BrandHeader.svelte` (new) | JossChat wordmark header used by Home_View and Login_View. |
| `shared/styles/tokens.css` | Add only the tokens the layout needs, such as stage gap, panel border and control-bar height. |
| `features/playground/effects.ts` + orchestrator | Add the `none` effect (see below). |

`Playground.svelte` and its picker, default effect (Spell), hints, fallback controls and diagnostics stay unchanged.

## Routing and entry

```ts
// entry.ts, view === 'home'
switch (result.kind) {
  case 'ok':                  return { view: 'home', mode: 'tester', me: result.me };
  case 'unauthenticated':     return { view: 'home', mode: 'guest' };
  case 'network-error':
  case 'unexpected-response': return { view: 'home', mode: 'guest', notice: 'session-unavailable' };
}
// view === 'login'
return result.kind === 'ok' ? { view: 'home', replacePath: '/' } : { view: 'login' };
```

The `session-unavailable` notice shows "Sign-in status unavailable" with a Retry control that re-runs `getMe`.

## Data Models

Type changes, all in memory with nothing persisted:

- `ViewName`: `landing` becomes `home`. `AuthViewName` gains `home`.
- `HomeMode`: `'guest' | 'tester'`.
- `AuthEntry`: a `home` variant with `mode: HomeMode`, an optional `me`, and an optional `notice`.
- `ActiveEffectId`: widened to `'none' | 'ghost' | 'spell'`.

## Layout

### Desktop landscape (width ≥ height)

```
┌──────────────────────────────────────────────────────────────────┐
│ JossChat                                   Connection_Status     │ Brand_Header
├────────────────────────────────┬─────────────────────────────────┤
│                                │                                 │
│          Remote_Panel          │          Local_Panel            │
│   (Remote_Video or "Sign in    │   (Local_Preview, mirrored,     │ Video_Stage
│    to meet people" in guest)   │    letterboxed)                 │ 50 : 50
│                                │                                 │
├────────────────────────────────┴─────────────────────────────────┤
│  [mic] [cam]      [ Start / Next ]      [Stop] [Report] [Block] [⚙]│ Control_Bar
└──────────────────────────────────────────────────────────────────┘
```

### Mobile portrait (width < height)

```
┌──────────────────────────┐ ← safe-area-inset-top
│ JossChat   Searching 0:12│ Brand_Header + Connection_Status
├──────────────────────────┤
│                          │
│       Remote_Panel       │ 50%
│                          │
├──────────────────────────┤
│                          │
│       Local_Panel        │ 50%
│        (mirrored)        │
├──────────────────────────┤
│ [mic][cam] [Start/Next]  │
│ [Stop][Report][Block][⚙] │ Control_Bar (one or two rows)
└──────────────────────────┘ ← safe-area-inset-bottom
```

Connection_Status sits in the header row on the right, next to the wordmark. Errors with a retry control, the paused notice and "Tap to play" overlay the affected panel. A report or block step opens as a strip directly above the Control_Bar.

### Secondary_Panel open

```
Mobile: bottom sheet                    Desktop: right side panel
┌──────────────────────────┐            ┌───────────────────────┬────────────┐
│ JossChat        Connected│            │ JossChat    Connected │ Settings ✕ │
├──────────────────────────┤            ├───────────┬───────────┤ Privacy    │
│       Remote_Panel       │            │  Remote   │  Local    │ Account    │
├──────────────────────────┤            │           │           │ Media      │
│ Settings               ✕ │            │           │           │ Effects    │
│ Privacy mode      [ on ] │            │           │           │ (testing)  │
│ you@example.com  Sign out│            ├───────────┴───────────┤            │
│ Camera / mic / video     │            │ [mic][cam] [Next] ... │            │
│ Effects (testing) ▸      │            └───────────────────────┴────────────┘
├──────────────────────────┤
│ [mic][cam] [Next]        │
│ [Stop][Report][Block][⚙] │
└──────────────────────────┘
```

The sheet and the side panel never cover the header or the Control_Bar, so Connection_Status, Stop, Report and Block stay reachable.

### CSS rules

- Split by `@media (min-aspect-ratio: 1/1)`: side by side with Remote_Panel on the left. Otherwise stacked with Remote_Panel on top. Each panel takes 50%.
- The page is a grid of header, stage and bar with `height: 100vh; height: 100dvh;`. Header, stage edges and bar get `env(safe-area-inset-*)` padding. The page does not scroll at 360×640 or 640×360.
- Both panels use the same border and placeholder styles. Videos use `object-fit: contain`.
- The Local_Panel mirrors with CSS `transform: scaleX(-1)`. The captured Composite_Canvas stays unmirrored, as in the current Lobby.

## None effect

The engines already handle "no effect". The Gesture_Engine maps a null `activeEffect` to the `"none"` pose set, and the renderer draws only the video unless the effect is `ghost` or `spell`. So `none` is a data entry plus one boundary mapping:

- `effects.ts`: add a `none` definition with `models: []` and `gestures: []`, and add `none` entries to each exhaustive `Record<ActiveEffectId, …>` (models, fallback controls, visual factories, labels, tracking subject, gesture hints). `DEFAULT_ACTIVE_EFFECT` stays `'spell'`, and the Playground list stays `['ghost', 'spell']`. Add `HOME_EFFECT_IDS = ['none', 'ghost', 'spell']` for the Effect_Testing_Section.
- Orchestrator: map `none → null` at the two existing assignments (Gesture_Engine input and `renderInput.activeEffect`). With no models, `loadModels` loads nothing and no inference runs.
- The Home_View starts on `none` in both modes and stores the choice only in component state, so a reload returns to `none`. Switching effects uses the existing `selectEffect`/`setActiveEffect` path and does not touch the Peer_Connection.
- The effect picker appears only in the Effect_Testing_Section.

## Control_Bar and Secondary_Panel

- Mic and camera are icon buttons with `aria-pressed` and names that state their state, such as "Mute microphone" or "Turn camera on".
- Start/Next is the dominant button. It reads "Start" in idle, ended and error, and "Next" during a Match.
- Stop, Report and Block are labelled. When they do not apply, they get `aria-disabled` and stay in the tab order. They are always unavailable in guest mode.
- In the `replaced` state, the existing "Reconnect here" control takes the Primary_Action slot.
- Every target is at least `--target-min`.
- The Secondary_Panel toggle (⚙) has `aria-expanded`. Opening moves focus into the panel. Closing with ✕ or Escape returns focus to the toggle. The panel holds Privacy_Mode (tester only, existing hint and rule), email and sign-out (tester only), the M2 camera, mic and outgoing-video status lines, and Effects (testing).

## Visual identity and accessibility

The design uses the existing dark tokens and spectral-violet accent, with new tokens added only in `tokens.css`. Outside the Secondary_Panel the screen shows only status, placeholders, errors and control labels. Decoration is static under Reduced_Motion, and M1 contrast rules apply. The view has one `h1`, which may be visually hidden, plus the existing focus-ring tokens. Focus order is header, Control_Bar, then the open panel or report/block step.

## Error handling

| Case | Behavior |
| --- | --- |
| Session read fails at `/` | Guest_Mode with the "Sign-in status unavailable" notice and Retry. |
| Camera, mic or render error | Existing describe and retry paths, shown as one sentence over the Local_Panel, outside the Secondary_Panel. |
| Guest denies camera | Existing camera placeholder with "Retry camera". |
| Remote freeze or Paused_State | Existing paused notice over the affected panel. |
| Autoplay blocked | Existing "Tap to play" in the Remote_Panel. |

Announcements go through the existing polite and assertive live regions.

## Preservation

- `engines/rtc/peerConnection.ts` (the `107b79c` Answerer behavior) and `peerConnection.test.ts` stay untouched.
- Stop ends the Match and keeps the preview.
- Pause/resume and the bfcache restore path stay as they are.
- Cleanup order stays chat controller first, then the Playground session.

## Testing Strategy

There are no new property-based tests and no Correctness Properties section (Requirement 11.8). The four new render tests are:

1. **Routing**: `/` → home, `/chat` → home via `replaceState`, unknown → home, `/playground` unchanged, `/login` with a session → `/`, sign-in → `/`, session-read failure → guest with notice.
2. **Guest isolation**: in guest mode the injected lobby-session factory is never called and no audio `getUserMedia` request happens.
3. **Attestation order**: a tester without an attestation sees the gate and no engine or socket is built. Confirming shows idle Home_View with the heading focused.
4. **None default**: the Home_Effect is `none` on load in both modes and no tracking model loads.

Update existing tests only where they assert the landing page, the lobby layout, the `/chat` entry or the default effect. The `apps/web` and `apps/api` Vitest suites, the type check and the `apps/web` build must pass.

**Manual verification** is recorded separately from the automated results. Run it on desktop Chrome and Android Chrome:

- Both split orientations, including window resizing on desktop and device rotation on Android.
- Safe areas on a notched device, with no page scroll at 360×640 and 640×360.
- A full two-device Match: Start, Next, Stop, Report, Block, then mute and camera-off as seen by the remote side.
- Effect switching between None, Ghost and Spell during a Match.
- Secondary_Panel open, close and Escape, with focus returning to the toggle.
- Guest preview, then Start → `/login`.
