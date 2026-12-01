# M3.2 manual verification: procedure and results record

Requirement 8.4 of the M3.2 secret gesture combo spec
(`.kiro/specs/m3-2-secret-gesture-combo/`). This document holds the
procedure for Gesture_Mode, the Fireball_Combo (Open_Palm → Fist →
Open_Palm), the Victory_Gesture Ghost_Toggle and the "Gesture tracking"
switch. The M3.1 cross-screen procedure is in
[`m3-1-manual-verification.md`](m3-1-manual-verification.md).

## Status

**Manual checks for the current build: partial observations for G02, G04,
G05 and G07; no row passed.** Every device cell in the manual results record
is "pending". The user's reports for the current build are under
"Observations for the current build". They do not name the device that
performed the gesture checks, and the results table has one column per
device, so the confirmed results are recorded in Notes only. G01, G03, G06
and G08 to G11 were not reported. Observations reported against an earlier
build are kept separately under "Observations against the previous timing".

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

## Timing

Gesture_Mode uses the M1 Spell gesture timing: no step timeouts and no
minimum charge time. Gesture thresholds, hysteresis, hand locking and
hand-loss cancellation are the same as in Spell. The only Gesture_Mode
timing rule is the provisional Combo_Cooldown below. Record a value that
feels wrong in the Notes column of the relevant row.

| Constant | Value |
| --- | --- |
| Combo_Cooldown after a Combo_Release | 1500 ms (600 ms flight + 900 ms cooldown) |

Change and reason: the first build used a summon → Fist timeout of 2000 ms,
a Fist → release timeout of 4000 ms and a minimum charge of 400 ms. In
manual testing the full combo failed in Gesture_Mode while the same
sequence worked in Spell (see below). An uncommitted diagnostic raised both
timeouts to 5000 ms; it was replaced by removing the timeouts and the
minimum charge entirely.

## Observations against the previous timing

Reported by the user from a manual run of the earlier build (2000/4000 ms
timeouts, 400 ms minimum charge). These are observations against the old
timing, not results for the current build, and do not fill any row of the
results record. Device and browser details were not recorded.

- Ghost toggle with the Victory_Gesture in Gesture_Mode worked.
- Fireball summon in Gesture_Mode worked, but the full combo
  (summon → Fist → Open_Palm release) failed.
- The same sequence worked in Spell.

## Observations for the current build

Reported by the user from a manual browser run of the current build (M1
gesture timing with only the 1500 ms Combo_Cooldown, and the HomeView
combo-reset fix below): "Manual browser testing confirms that the Fireball
combo now works". The full Open_Palm → Fist → Open_Palm combo released a
Fireball in Gesture_Mode.

Not reported in that first report: device, browser and browser version,
date, whether the run was inside a Match with a partner, and anything about
the receiver side.

Fix in this build: the summon or charge disappearing after about 1–2 s was
caused by the HomeView Combo_Reset effect running on every chat controller
publish, because it read fields of the `ui` object, which is a new object
on each publish. The effect now depends only on the primitive `matchId` and
`kind` values and resets the combo only when one of them changes. A
regression test in `homeView.render.test.ts` covers a publish that keeps the
Match and kind.

### Second report: Linux desktop Chrome and Pixel 7 Android Chrome

Recorded: date not reported. Source: the user's report of a manual run on
Linux desktop Chrome and Pixel 7 Android Chrome: "Manual testing on Linux
desktop Chrome and Pixel 7 Android Chrome was successful. Confirmed: WebRTC
video chat. Cross-screen Fireball delivery. Full Fireball gesture combo.
Long summon and long charge. Victory gesture and Ghost toggle."

Confirmed by this report:

- Full Open_Palm → Fist → Open_Palm combo (G02, partial).
- Cross-screen Fireball delivery between the two devices (G02 receiver
  side, partial; see M02/M03 in the M3.1 record).
- Long summon (G04) and long charge (G05). Hold durations were not
  reported.
- Victory_Gesture Ghost toggle (G07 step 1 only).

Not reported: date, commit hash, Chrome versions, network setup, which
device performed the gesture checks, the direction of Fireball delivery,
orientation, whether the combo release itself produced the delivered
Fireball, the G02 Ghost-transformed repeat and other-hand step, and the G07
mid-combo ignore. Because the performing device is not known and the table
has one column per device, no device cell is marked "pass"; the confirmed
parts are in the Notes of G02, G04, G05 and G07.

## Automated results

Final checkpoint (task 5.3), run on 2026-11-30 after the timing change and
the HomeView combo-reset fix, sequentially (`pnpm test`, then
`pnpm typecheck`, then `pnpm build`) on the uncommitted working tree on top
of commit `0547fa2`, Node.js v24.22.3, Linux. The user's `pnpm dev` (Vite
and `tsx watch`) was running idle at the same time; no other test,
typecheck or build process was. These are automated results only. They say
nothing about real cameras, devices or browsers.

| Command | Result |
| --- | --- |
| `pnpm test`, `packages/shared` | passed: 4 files, 106 tests, 2.61 s |
| `pnpm test`, `apps/api` | passed: 29 files, 354 tests, 36.32 s |
| `pnpm test`, `apps/web` | passed: 63 files, 958 tests, 26.15 s |
| `pnpm typecheck` | passed: `tsc` for `packages/shared` and `apps/api`; `svelte-check --fail-on-warnings` for `apps/web` found 0 errors and 0 warnings |
| `pnpm build` (Vite build of `apps/web`) | passed, 309 modules; Vite warns that the main chunk is larger than 500 kB (`index-*.js` 879.53 kB, 245.47 kB gzip; M3.1 recorded 875.30 kB, 244.27 kB gzip). `vision_bundle-*.js` 154.07 kB (45.41 kB gzip), CSS 32.64 kB (5.82 kB gzip) |

The root `pnpm test` passed on the first run, so no package suite was
rerun. The `apps/web` count dropped from 959 to 958 because the timing
change removed the timeout, early-release and deadline-first tests and
added the quick-release, no-timeout and HomeView regression tests. The
earlier run had hit the 5000 ms Vitest timeout in
`gestureEngine.property.test.ts` › "Property 2b" under concurrent package
runs; it did not recur here, but it is not fixed and can recur under CPU
contention.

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
   visual appears), open the palm.
3. Expected on A: one Cross_Screen_Animation travels to the Remote_Panel; no
   second in-canvas projectile. Expected on B: one Fireball arrives on the
   Local_Panel as in M3.1, and B saw the summon and charge visuals on A's
   video.
4. Repeat with Ghost transformed on A. Expected: same result.
5. Hold up an open palm with the other hand during a combo. Expected: it
   does not affect the combo.

### G03 Quick release

The earlier early-release check no longer applies: there is no minimum
charge time.

1. In a Match, summon, make a fist and open the palm as quickly as the
   gestures register (well under 0.5 s on the fist).
2. Expected: the release succeeds exactly as in G02: one Fireball is sent
   and B sees it arrive.

### G04 Long summon (no timeout)

The earlier summon-timeout check no longer applies.

1. Summon and hold the open palm for more than 5 s without making a fist,
   then make a fist and open the palm.
2. Expected: the summon visual stays until the fist, and the combo then
   releases as in G02.

### G05 Long charge (no timeout)

The earlier charge-timeout check no longer applies.

1. Summon, make a fist and keep the fist for more than 5 s, then open the
   palm.
2. Expected: the charge visual stays until the release, and the combo then
   releases as in G02.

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
| G02 Full combo in a Match | pending | pending (best effort) | Partial observations, current build. First report: local full combo releases a Fireball in Gesture_Mode (device not recorded). Second report (date not reported; Linux desktop Chrome + Pixel 7 Android Chrome): full combo confirmed and cross-screen Fireball delivery confirmed. Not reported: performing device, delivery direction, that the delivered Fireball came from the combo release, receiver seeing summon/charge visuals, Ghost-transformed repeat, other-hand step. |
| G03 Quick release | pending | pending (best effort) | |
| G04 Long summon (no timeout) | pending | pending (best effort) | Observed pass, device not reported (second report, date not reported; Linux desktop Chrome + Pixel 7 Android Chrome). Hold duration not reported. Device cells stay pending because the performing device is unknown. |
| G05 Long charge (no timeout) | pending | pending (best effort) | Observed pass, device not reported (second report, date not reported; Linux desktop Chrome + Pixel 7 Android Chrome). Hold duration not reported. Device cells stay pending because the performing device is unknown. |
| G06 Cooldown | pending | pending (best effort) | |
| G07 Victory toggle and mid-combo ignore | pending | pending (best effort) | Partial observation (second report, date not reported; Linux desktop Chrome + Pixel 7 Android Chrome): step 1 Victory_Gesture Ghost toggle confirmed, device not reported. Step 2 mid-combo ignore not reported, pending. |
| G08 Face_Model lazy load | pending | pending (best effort) | |
| G09 Tracking switch defaults and off state | pending | pending (best effort) | |
| G10 Unavailable message | pending | pending (best effort) | |
| G11 Guest local release | pending | pending (best effort) | |

For each filled-in row, add to Notes: date, commit hash, Chrome version,
device model or OS, orientation, network setup and any timing constant that
felt wrong.
