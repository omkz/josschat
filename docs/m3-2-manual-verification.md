# M3.2 manual verification: procedure and results record

Requirement 8.4 of the M3.2 secret gesture combo spec
(`.kiro/specs/m3-2-secret-gesture-combo/`). This document holds the
procedure for Gesture_Mode, the Fireball_Combo (Open_Palm → Fist →
Open_Palm), the Victory_Gesture Ghost_Toggle and the "Gesture tracking"
switch. The M3.1 cross-screen procedure is in
[`m3-1-manual-verification.md`](m3-1-manual-verification.md).

## Status

**Manual checks: not run.** Every row in the manual results record is
"pending". This document claims nothing about gesture behavior on a real
device or browser until a row is filled in from a real run.

Rules for this record:

- Only results from real runs with real cameras count. Automated tests
  (jsdom, fake timers, mock channels) are recorded in the automated section
  only and never count as manual results.
- A row changes from "pending" to "pass" or "fail" only after the check has
  been performed on the stated device and browser.
- Android Chrome is best effort. A failure there is recorded as a result and
  does not block the milestone.
- Every entry records device, browser version, date, orientation, check and
  result.
- Never paste passwords, the auth secret, the TURN secret, session cookies,
  SDP, ICE candidates or Interaction_Channel message contents into this
  document.

## Provisional timing constants

These values are accepted for implementation and are to be tuned during
manual testing. Record any value that feels wrong in the Notes column of
the relevant row, with what felt wrong.

| Constant | Value |
| --- | --- |
| Combo_Timeout, summon → Fist | 2000 ms |
| Combo_Timeout, Fist → release | 4000 ms |
| Minimum_Charge, Fist → accepted release | 400 ms |
| Combo_Cooldown after a Combo_Release | 1500 ms |

## Automated results

Final checkpoint (task 5.3), run sequentially on the uncommitted working
tree on top of commit `c84a76c`, Node.js v24.22.3, Linux. A Vite dev server
was running at the same time; no other test, typecheck or build process was.
These are automated results only. They say nothing about real cameras,
devices or browsers.

| Command | Result |
| --- | --- |
| `pnpm test`, `packages/shared` | passed: 4 files, 106 tests |
| `pnpm test`, `apps/api` | passed: 29 files, 354 tests |
| `pnpm test`, `apps/web` (first run) | failed: 62 of 63 files, 958 of 959 tests passed. `gestureEngine.property.test.ts` › "Property 2b: stepGestures hysteresis is bounded and independent per hand" hit the 5000 ms Vitest timeout (6584 ms) while `apps/web` and `apps/api` suites ran concurrently under `pnpm --recursive` |
| `vitest run src/engines/gestures/gestureEngine.property.test.ts` (rerun, alone) | passed: 1 file, 3 tests, 1.26 s |
| `pnpm --filter @josschat/web test` (rerun, alone) | passed: 63 files, 959 tests, 11.18 s |
| `pnpm typecheck` | passed: `tsc` for `packages/shared` and `apps/api`; `svelte-check --fail-on-warnings` for `apps/web` found 0 errors and 0 warnings |
| `pnpm build` (Vite build of `apps/web`) | passed, 309 modules; Vite warns that the main chunk is larger than 500 kB (`index-*.js` 880.59 kB, 245.67 kB gzip; M3.1 recorded 875.30 kB, 244.27 kB gzip). `vision_bundle-*.js` 154.07 kB (45.41 kB gzip), CSS 32.64 kB (5.82 kB gzip) |

The timed-out property test is unchanged by M3.2 and passes in about 1 s
when the web suite runs without the API suite in parallel. Its test file and
timeout were not changed. The timeout is an open issue for the root
`pnpm test` script under CPU contention, not a passing result.

## Setup

1. Follow the setup in [`m2-manual-verification.md`](m2-manual-verification.md#setup):
   install, models, `.env`, migration, two tester accounts and `pnpm dev`.
2. Desktop Chrome is tester A (primary). Tester B is a second computer with
   desktop Chrome, or Android Chrome through the HTTPS tunnel to the Vite
   dev server only, as described in that document. Never tunnel the API port.
3. Record the commit hash (`git rev-parse --short HEAD`), the Chrome version
   (`chrome://version`) and the OS or device model in the first row you fill in.
4. The "Gesture tracking" switch and the Effect_Selector are in the
   Secondary_Panel. Open DevTools → Network, filter on `.task`, to see when
   `hand_landmarker.task` and `face_landmarker.task` load.

"Combo" below means Open_Palm, then Fist, then Open_Palm on the same hand,
each held briefly so the Gesture_Engine registers it.

## Procedure

### G01 Gesture_Mode default and no instructions

1. Sign in on A and open the Home_View.
2. Expected: the Effect_Selector shows "Gestures" selected, with None, Ghost
   and Spell still listed. The Home_View shows no gesture or combo
   instructions. Spell and Ghost still behave as in M1 when selected.

### G02 Full combo in a Match

1. Start on A and B and wait for the Match. Effect is Gestures on A.
2. On A, show an open palm (summon visual appears), make a fist (charge
   visual appears), hold at least 0.5 s, open the palm.
3. Expected on A: one Cross_Screen_Animation travels to the Remote_Panel; no
   second in-canvas projectile. Expected on B: one Fireball arrives on the
   Local_Panel as in M3.1, and B saw the summon and charge visuals on A's
   video.
4. Repeat with Ghost transformed on A. Expected: same result.
5. Hold up an open palm with the other hand during a combo. Expected: it
   does not affect the combo.

### G03 Early release

1. In a Match, summon, make a fist and open the palm within about 0.3 s.
2. Expected: the summon and charge visuals disappear, nothing is sent and B
   sees no Fireball.

### G04 Summon timeout

1. Summon and hold the open palm (or lower the hand slightly) without making
   a fist for more than 2 s.
2. Expected: the summon visual disappears after about 2 s and nothing is
   sent. A fist made afterwards does not charge.

### G05 Charge timeout

1. Summon, make a fist and keep the fist for more than 4 s.
2. Expected: the charge visual disappears after about 4 s and nothing is
   sent. Opening the palm afterwards does not release.

### G06 Cooldown

1. Complete a combo, then immediately start a new one.
2. Expected: an open palm within about 1.5 s of the release does not summon.
   After 1.5 s, and after the M3.1 flight has ended, a new combo works.

### G07 Victory toggle and mid-combo ignore

1. Show a victory sign. Expected: Ghost turns on. Lower the hand, show it
   again. Expected: Ghost turns off.
2. Summon or charge, then show a victory sign with the other hand. Expected:
   Ghost does not toggle and the combo continues.

### G08 Face_Model lazy load

1. Reload the page, start the camera with Gestures selected and watch the
   Network panel.
2. Expected: only `hand_landmarker.task` loads.
3. Show a victory sign. Expected: `face_landmarker.task` loads now; while it
   loads or the face is not tracked, the existing Ghost face-loss
   presentation shows. Toggle Ghost off and on again. Expected: no second
   face model request in this Camera_Session.

### G09 Tracking switch defaults and off state

1. Desktop Chrome: open the Secondary_Panel. Expected: "Gesture tracking" is
   on. Android Chrome: expected off.
2. Toggle the switch with mouse or touch and with the keyboard (Tab, Space).
   Expected: the state changes and is announced as a switch.
3. With the camera running, turn the switch off. Expected: summon or charge
   visuals disappear, gestures do nothing, no `.task` request appears and
   the Throw_Button still works in a Match.
   Video, audio, Next and Stop are unchanged.
4. Turn it on again. Expected: the hand model loads and gestures work.
5. Reload the page. Expected: the switch is back at the device default.
6. Before pressing Start on the camera, expected: no `.task` request.

### G10 Unavailable message

1. In DevTools Network, block the request URL pattern `*hand_landmarker.task`
   and reload, then start the camera.
2. Expected: the Secondary_Panel shows "Gesture tracking unavailable". The
   Match, remote video, outgoing video and Throw_Button keep working.
3. Remove the block afterwards.

### G11 Guest local release

1. Sign out (Guest_Mode), start the camera with Gestures selected.
2. Perform a combo. Expected: the in-canvas Fireball projectile plays
   locally. DevTools Network shows no request caused by the release.
3. Victory sign toggles Ghost as in G07.

## Manual results record

| Check | Desktop Chrome (primary) | Android Chrome | Notes |
| --- | --- | --- | --- |
| G01 Gesture_Mode default and no instructions | pending | pending (best effort) | |
| G02 Full combo in a Match | pending | pending (best effort) | |
| G03 Early release | pending | pending (best effort) | |
| G04 Summon timeout | pending | pending (best effort) | |
| G05 Charge timeout | pending | pending (best effort) | |
| G06 Cooldown | pending | pending (best effort) | |
| G07 Victory toggle and mid-combo ignore | pending | pending (best effort) | |
| G08 Face_Model lazy load | pending | pending (best effort) | |
| G09 Tracking switch defaults and off state | pending | pending (best effort) | |
| G10 Unavailable message | pending | pending (best effort) | |
| G11 Guest local release | pending | pending (best effort) | |

For each filled-in row, add to Notes: date, commit hash, Chrome version,
device model or OS, orientation, network setup and any timing constant that
felt wrong.
