# M3.1 manual verification: procedure and results record

Requirements 1.3, 8.2, 8.3 and 8.4 of the M3.1 cross-screen interaction spec
(`.kiro/specs/m3-1-cross-screen-interaction/`). This document holds the
automated check results and the two-device procedure for the temporary
Throw Fireball button, the Interaction_Channel and the cross-screen Fireball
animation. The M2 call procedure is in
[`m2-manual-verification.md`](m2-manual-verification.md) and the M2.5
Home_View procedure is in [`m2-5-manual-verification.md`](m2-5-manual-verification.md).

## Status

**Manual checks: partial observations for M02, M03 and M08; no row fully
passed.** The user reported working WebRTC video chat and cross-screen
Fireball delivery between Linux desktop Chrome and Pixel 7 Android Chrome
(see "Recorded results" below). The direction of delivery and the other
expected results of those rows were not reported, so every device cell
except the video chat part of M08 is still "pending". M01 and M04 to M07
were not reported and stay "pending".

### Recorded results

Recorded: date not reported. Source: the user's report of a manual run on
Linux desktop Chrome and Pixel 7 Android Chrome: "Manual testing on Linux
desktop Chrome and Pixel 7 Android Chrome was successful. Confirmed: WebRTC
video chat. Cross-screen Fireball delivery." Commit hash, Chrome versions,
orientation, Home_Effect and network setup were not reported.

Rules for this record:

- Only results from real runs on two real devices with real cameras and
  microphones count. Automated tests (jsdom, mock channels, fake timers) are
  recorded in the automated section only and never count as manual results.
- A row changes from "pending" to "pass" or "fail" only after the check has
  been performed on the stated device and browser.
- Android Chrome AR interaction (M01 to M07 on Android) is best effort. A
  failure there is recorded as a result and does not block the milestone.
  Ordinary video chat on Android Chrome (M08) must pass.
- Every entry records device, browser version, date, orientation, check and
  result.
- Never paste passwords, the auth secret, the TURN secret, session cookies,
  SDP, ICE candidates or Interaction_Channel message contents into this
  document.

## Automated results

Run once on the M3.1 working tree before commit, Linux (8 cores), Node.js,
from the repository root. Commands and results are in the order they were
run.

| Command | Result |
| --- | --- |
| `pnpm typecheck` (`tsc` for `packages/shared` and `apps/api`, `svelte-check --fail-on-warnings` for `apps/web`) | first run **failed** in `packages/shared` (see below); `apps/api` passed; `apps/web` svelte-check 0 errors and 0 warnings |
| `pnpm build` (Vite build of `apps/web`) | passed, 308 modules; Vite warns that the main chunk is larger than 500 kB (`index-*.js` 875.30 kB, 244.27 kB gzip) |
| `pnpm test` (`vitest run` in every package) | `packages/shared`: 4 files, 106 tests passed. `apps/web`: 3 tests **failed** with a 5000 ms timeout (see below). `apps/api` summary not captured in this run |
| `pnpm --filter @josschat/shared typecheck` (rerun after fix) | passed |
| `pnpm --filter @josschat/shared exec vitest run src/interaction.test.ts` (rerun after fix) | 1 file, 6 tests passed |
| `pnpm --filter @josschat/api test` | 29 files, 354 tests passed |
| `pnpm --filter @josschat/web test` (rerun) | 61 files passed, 1 file failed; 931 tests passed, 1 failed (5000 ms timeout, see below) |
| `pnpm --filter @josschat/web exec vitest run src/engines/gestures/gestureEngine.property.test.ts` (rerun of the failed file) | 1 file, 3 tests passed |
| `pnpm --filter @josschat/web test` (single rerun with no other test, build or typecheck process running; load average 4.76 at start) | 62 files passed, 0 failed; 932 tests passed, 0 failed; duration 17.52 s |

Failures and changes:

1. `packages/shared` typecheck: `src/interaction.test.ts(23,16): error
   TS2304: Cannot find name 'TextEncoder'`. The package's `tsconfig.json`
   uses `lib: ["ES2022"]` without DOM or Node types. This test came from
   M3.1 task 1.2. The fix uses the package's own `utf8ByteLength` from
   `signaling.ts` instead of `TextEncoder` to check that the message is
   1025 bytes. The assertion is unchanged; only the byte counter changed.
2. `apps/web` timeouts: in the first `pnpm test` run, typecheck, build and
   all three test suites ran at the same time and the load average reached
   18 on 8 cores. Three M1 gesture tests timed out at 5000 ms:
   `gestureEngine.test.ts` "Shield_Pose distinctness … never classifies …",
   and `gestureEngine.property.test.ts` "Property 2a" and "Property 2b".
   In the web-only rerun (load average about 14), "Property 2b" timed out
   again at 5295 ms. A rerun of only that file passed all 3 tests. M3.1 did
   not change `apps/web/src/engines/gestures/` (no diff against `HEAD`). The
   timeout and the tests were not changed. These tests run close to the
   5 s default timeout under load. That is an existing M1 issue to address
   separately. A later single run of the full `apps/web` suite, with no
   other test, build or typecheck process running (a user-started Vite dev
   server was idle, load average 4.76 at start), passed all 62 files and
   932 tests. The earlier timeouts are kept here as an observation under
   load; they did not recur on the idle run.

Not part of this run: Playwright end-to-end tests (`pnpm test:e2e`).

## Setup

1. Follow the setup in [`m2-manual-verification.md`](m2-manual-verification.md#setup):
   install, models, `.env`, migration, two tester accounts and `pnpm dev`.
2. Use two real devices: desktop Chrome as tester A (primary) and a second
   device as tester B. For B, use a second computer with desktop Chrome, or
   Android Chrome through the HTTPS tunnel to the Vite dev server only, as
   described in that document. Never tunnel the API port.
3. Record the commit hash (`git rev-parse --short HEAD`), the Chrome version
   (`chrome://version`) and the OS or device model in the first row you fill in.
4. The Home Settings panel no longer has the "Effects" and "Cross-screen"
   testing sections, so there is no Throw Fireball button on Home. Steps in
   this document that say "press Throw Fireball" (M01 to M07) cannot be run
   from the Home UI anymore. On Home, a throw comes only from the secret
   gesture combo release (a local flight without a partner, a cross-screen
   flight in a Match). The button remains on `/playground`. These steps
   were not re-run after the removal.

## Procedure

Each check lists the expected result. "Flight" means the Fireball orb that
travels between the panel centres in about 1.2 s and then disappears.

### M01 Button availability

1. Sign in on A and open the Secondary_Panel while idle.
2. Expected: the Throw Fireball button is shown and available
   (`aria-disabled="false"`), reachable with Tab, with the hint
   "No partner connected: the fireball plays on your screen only".
   Activating it plays the outgoing Fireball on your own screen for about
   1.2 s and sends nothing. While it plays the button is marked unavailable.
3. Start on A and B and wait for the Match. Expected: once remote video
   plays, the hint disappears and the button becomes available. The
   Connection_Status is the same as in M2.5.

### M02 Throw A → B

1. On A, press Throw Fireball.
2. Expected on A: one orb travels from the Local_Panel to the Remote_Panel
   and disappears within 1.5 s. The screen reader live region announces
   "Fireball sent". Pressing again during the flight does nothing.
3. Expected on B: one orb travels from the Remote_Panel to the Local_Panel
   and disappears within 1.5 s. The live region announces "Fireball received".
4. Expected on both: the orb is not mirrored with the Local_Preview, the
   Home_Effect (None, Ghost or Spell) stays unchanged, and the partner's
   video does not show the orb (it is not part of the transmitted canvas).
5. Repeat with the Home_Effect set to None, Ghost and Spell.
6. Visual quality (flight look, not verified in a browser or on a device):
   the flame body is the real Spell flame shader (`fireballShader.ts`,
   Spell palette, full-charge intensity and swirl), drawn on one shared small
   WebGL surface (128 x 128 px, created on the first throw and reused) and
   copied into a canvas inside the head box, so it should flicker, rise and
   swirl like the Spell flame. It stays upright on screen. The head is
   twice the earlier size (9rem; one knob, `FLIGHT_FLAME_SCALE`), centred on the
   same path. The CSS white-hot core, about ten small embers shed along the
   path and the fire trail are still CSS. Check that the flame edge has no
   dark halo or hard square edge, that two simultaneous flights (A and B
   throwing together) both animate, and that there are no dropped frames on
   a mid-range Android device. Fallback: if WebGL 2 is unavailable, the
   context is lost, or rendering throws, the flight switches to the CSS
   flame approximation (wisps, flicker, sway); the frame loop runs only
   while a flight is active. With reduced motion on, no WebGL is created and
   only the static target glow appears (no orb, trail or embers). The Vitest
   suite covers only the uniform values, time mapping, fallback decision and
   hub cleanup with fakes; the Three.js backend and the premultiplied-alpha
   blending have not been run in any browser by the task that added them.

### M03 Throw B → A

1. Repeat M02 with B pressing Throw Fireball.
2. Expected: the same results with A and B swapped.

### M04 Both split orientations

1. Desktop Chrome: run M02 and M03 with the window in landscape (side by
   side, Remote_Panel left) and in portrait (stacked, Remote_Panel on top).
   Android Chrome: rotate the phone.
2. Expected: the orb travels from the centre of the source panel to the
   centre of the target panel in both layouts. The layout, Control_Bar and
   Secondary_Panel look and behave as in M2.5.

### M05 Next and Stop during a flight

1. On A, press Throw Fireball and press Next before the orb disappears.
   Expected: the orb disappears on both screens at once, the Match ends,
   and no orb appears in the next Match.
2. Match again. On B, press Throw Fireball and press Stop on A during the
   flight. Expected: the orb disappears on both screens at once, A returns
   to idle, and the button on A shows the idle hint again.

### M06 Reduced motion

1. On one device, turn on reduced motion (DevTools Rendering →
   `prefers-reduced-motion: reduce`, or Android "Remove animations").
2. Throw from each side.
3. Expected on the reduced-motion device: no travelling orb; a static glow
   on the target panel (Remote_Panel for sent, Local_Panel for received)
   fades out within 1 s. The live region announcements are unchanged.

### M07 Forced Interaction_Channel failure while video continues

The app does not expose the channel. Capture it on the Offerer with a
DevTools console snippet before the Match:

1. On both A and B, before pressing Start, paste into the DevTools console:

   ```js
   const orig = RTCPeerConnection.prototype.createDataChannel;
   RTCPeerConnection.prototype.createDataChannel = function (...args) {
     const channel = orig.apply(this, args);
     window.__interactionChannel = channel;
     return channel;
   };
   ```

2. Start on both and wait for the Match. On the device where
   `window.__interactionChannel` is defined (the Offerer), run
   `window.__interactionChannel.close()`.
3. Expected on both: the Throw Fireball button becomes unavailable with
   "Interaction unavailable" next to it. The Match, the Connection_Status,
   the remote video and audio, and the outgoing video keep running. Mic and
   camera toggles, Next, Stop, Report and Block still work.
4. Run step 2 again during a flight. Expected: the orb disappears, and the
   call keeps running as in step 3.
5. Press Next and match again. Expected: the new Match has a working button.
6. Reload the page afterwards to remove the snippet.

### M08 Ordinary video chat on Android Chrome

1. Run V06 steps 1 to 5 of [`m2-5-manual-verification.md`](m2-5-manual-verification.md#v06-full-two-device-match)
   with Android Chrome as B and do not use the Throw Fireball button.
2. Expected: video, audio, mute, camera off, Next and Stop work as in M2.5.

## Manual results record

| Check | Desktop Chrome (primary) | Android Chrome | Notes |
| --- | --- | --- | --- |
| M01 Button availability | pending | pending (best effort) | |
| M02 Throw A → B | pending | pending (best effort) | Partial observation (date not reported): user confirmed cross-screen Fireball delivery between Linux desktop Chrome and Pixel 7 Android Chrome. Direction not reported, so this row stays pending. Live region announcements, press during flight, mirroring, Home_Effect repeats (None, Ghost, Spell), commit, Chrome versions, orientation and network setup not reported. |
| M03 Throw B → A | pending | pending (best effort) | Partial observation (date not reported): same report as M02. Direction not reported, so this row stays pending; the report does not show that delivery worked in both directions. |
| M04 Both split orientations | pending | pending (best effort) | |
| M05 Next and Stop during a flight | pending | pending (best effort) | |
| M06 Reduced motion | pending | pending (best effort) | |
| M07 Forced channel failure while video continues | pending | pending (best effort) | |
| M08 Ordinary video chat | n/a | partial: video chat pass (Pixel 7); audio, mute, camera off, Next and Stop pending (required) | Partial observation (date not reported): user confirmed WebRTC video chat between Linux desktop Chrome (partner) and Pixel 7 Android Chrome. Audio, mute, camera off, Next and Stop were not reported separately and stay pending. Commit, Chrome versions, orientation and network setup not reported. |

For each filled-in row, add to Notes: date, commit hash, Chrome version on
both devices, device model or OS, orientation, Home_Effect and network setup.
