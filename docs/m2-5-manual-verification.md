# M2.5 manual verification: procedure and results record

Requirements 11.3, 11.7 and 11.9 of the M2.5 UI/UX redesign spec
(`.kiro/specs/m2-5-ui-ux-redesign/`). This document holds the automated
check results for the redesign and the real-browser and real-device
procedure for the new homepage, the split-screen Video_Stage, the
Control_Bar, the Secondary_Panel, the None effect and the guest preview.
The M2 call procedure is in [`m2-manual-verification.md`](m2-manual-verification.md)
and the M1 playground procedure is in [`manual-verification.md`](manual-verification.md).

## Status

**Manual checks: not run.** Every row in the manual results record is
"pending". This document claims no redesign behavior works on any real
device or browser until a row is filled in from a real run.

Rules for this record:

- Only results from real runs with real cameras and microphones count.
  Automated tests (jsdom render tests, Playwright with fake media) are
  recorded in the automated section only and never count as manual results.
- A row changes from "pending" to "pass" or "fail" only after the check has
  been performed on the stated device and browser.
- Every entry records device, browser version, date, viewport or
  orientation, check and result.
- Never paste passwords, the auth secret, the TURN secret, session cookies,
  SDP or ICE candidates into this document.

## Automated results

Run once on the redesign working tree before commit, Linux, Node.js, from the
repository root.

| Command | Result |
| --- | --- |
| `pnpm --filter @josschat/web test` (`vitest run`) | 61 files, 924 tests passed |
| `pnpm --filter @josschat/web exec vitest run src/engines/rtc/peerConnection.test.ts` | 1 file, 21 tests passed |
| `pnpm --filter @josschat/api test` (`vitest run`) | 29 files, 354 tests passed |
| `pnpm typecheck` (`tsc` for `packages/shared` and `apps/api`, `svelte-check --fail-on-warnings` for `apps/web`) | passed, svelte-check 0 errors and 0 warnings |
| `pnpm build` (Vite build of `apps/web`) | passed, 304 modules; Vite warns that the main chunk is larger than 500 kB (865.86 kB, 240.04 kB gzip) |

The first web test run had 1 failure: `base.reducedMotion.test.ts` rejected
an `animation: none !important` rule in `HomeView.svelte`. The `!important`
was removed (the rule already wins by source order) and the second run passed
as listed above. The test was not changed.

`git diff --stat HEAD -- apps/web/src/engines packages/shared` and
`git status -- apps/web/src/engines packages/shared` showed no changes. The
None effect is mapped to `null` in `features/playground/orchestrator.ts`, so
no engine file needed a change, and `engines/rtc/` is untouched.

## Setup

1. Follow the setup in [`m2-manual-verification.md`](m2-manual-verification.md#setup):
   install, models, `.env`, migration, two tester accounts and `pnpm dev`.
2. For Android Chrome, use the HTTPS tunnel to the Vite dev server only, as
   described in "Computer and Android Chrome over the HTTPS tunnel" in that
   document. Never tunnel the API port.
3. Record the commit hash (`git rev-parse --short HEAD`), the Chrome version
   (`chrome://version`) and the OS or device model in the first row you fill in.
4. Desktop viewport sizes: open Chrome DevTools, toggle the device toolbar
   and enter the size as a custom "Responsive" width and height.

## Procedure

Each check lists the expected result. Run each check on desktop Chrome and on
Android Chrome unless the check says otherwise.

### V01 Guest preview and Start → `/login`

1. Sign out (or use a fresh incognito window) and open `/`.
2. Expected: the JossChat Brand_Header, the Video_Stage with the local camera
   preview in the Local_Panel (mirrored), and the Remote_Panel placeholder
   "Sign in to meet people". The browser asks for the camera only, not the
   microphone.
3. Expected: Stop, Report and Block are shown as unavailable and stay
   reachable with Tab. The Secondary_Panel shows no tester-only sections
   (Privacy mode, email, sign-out, call status lines).
4. Press Start. Expected: the camera light turns off, the address bar shows
   `/login`, and the Login page shows the Brand_Header and a link to `/`.
5. Open `/chat` directly. Expected: the address bar changes to `/` and the
   homepage is shown.

### V02 Sign-in, attestation and idle Home_View

1. On `/login`, sign in as a tester. Expected: you land on `/`.
2. For a tester who has not attested yet: the adult attestation gate shows
   full page with the Brand_Header, and no camera prompt appears. Confirm.
   Expected: the idle Home_View appears and focus is on its heading.
3. Open `/login` again while signed in. Expected: the address bar changes to
   `/` and the Home_View is shown.
4. Expected: the Home_Effect is None on load (no effect drawn, no tracking
   model requested in the DevTools Network panel).

### V03 Split orientation by resizing (desktop Chrome)

1. In the Home_View, resize the window from portrait to landscape and back.
2. Expected in portrait (height greater than width): the panels are stacked,
   Remote_Panel on top, Local_Panel below.
3. Expected in landscape (width at least height): the panels are side by side
   at 50/50, Remote_Panel on the left.
4. Expected: both panels have the same border and placeholder style, the
   video is letterboxed (`object-fit: contain`) without cropping, and only
   the Local_Panel is mirrored.

### V04 Split orientation by rotation (Android Chrome)

1. In the Home_View, rotate the phone between portrait and landscape, with
   and without an active Match.
2. Expected: the same layouts as V03 follow the rotation, the call keeps
   running, and the Control_Bar stays visible.

### V05 Safe areas and no scrolling at 360×640 and 640×360

1. Desktop Chrome: set the device toolbar to 360×640, then 640×360.
2. Android Chrome: use a phone with a notch or gesture bar, in portrait and
   landscape.
3. Expected: the page does not scroll in either direction; the Brand_Header,
   the Video_Stage and the Control_Bar all fit. On the phone, no content or
   control sits under the notch, the status bar or the gesture bar.
4. Expected: every Control_Bar button is at least the minimum target size and
   is not clipped.

### V06 Full two-device Match

Use desktop Chrome as tester A and Android Chrome as tester B (or two
desktop profiles if no phone is available, and note that in the row).

1. Both press Start. Expected: the Connection_Status shows searching with the
   elapsed time, then a Match; remote video and audio play in both
   Remote_Panels. If Chrome blocks autoplay, a "Tap to play" control appears
   on the Remote_Panel and plays the video when tapped.
2. A mutes the microphone. Expected: the mic button shows the muted state
   (`aria-pressed`), and B no longer hears A. Unmute and confirm B hears A.
3. A turns the camera off. Expected: B sees A's video stop (black or
   placeholder). Turn it back on and confirm B sees A again. Repeat 2 and 3
   from B.
4. A presses Next. Expected: the Match ends for both, A searches again.
   Start again on B so the two meet again.
5. A presses Stop. Expected: A returns to idle, B is told the Match ended.
6. Match again. A presses Report, picks a reason and confirms in the strip
   above the Control_Bar. Expected: a confirmation, the Match ends.
7. Match again (if the report did not block the pair). A presses Block and
   confirms. Expected: the Match ends and the two testers are not matched
   again.
8. While idle, open a second signed-in tab for A and press Start there.
   Expected: the first tab shows "Reconnect here" in the Primary_Action slot.

### V07 Switching effects during a Match

1. Not runnable on Home: the "Effects (testing)" picker was removed from the
   Settings panel and Home always starts in Gesture_Mode. Run this check on
   `/playground`, which still has the picker (no Match there), or skip it.
   Original step: switch None → Ghost → Spell → None.
2. Expected: the local preview and the remote side both show the selected
   effect after a short delay; the call does not drop or renegotiate (no
   freeze longer than about a second, the Connection_Status stays matched).
3. Expected: with None, no effect is drawn and the tracking models are not
   requested again; with Ghost or Spell, the gesture hint and fallback
   controls for that effect appear.

### V08 Secondary_Panel with Escape and focus return

1. Using only the keyboard, Tab to the Secondary_Panel toggle and press
   Enter. Expected: the toggle reports `aria-expanded="true"`, focus moves
   into the panel, and the panel is a bottom sheet in portrait or a right
   side panel in landscape. It never covers the Brand_Header or the
   Control_Bar.
2. Press Escape. Expected: the panel closes and focus returns to the toggle.
3. Open it again and close it with ✕. Expected: the same focus return.
4. On Android, open and close the panel by touch in both orientations.

### V09 Reduced motion

1. Turn on reduced motion (DevTools Rendering → `prefers-reduced-motion:
   reduce`, or Android "Remove animations").
2. Expected: the searching dot in the Connection_Status is static, and
   Control_Bar button state changes have no visible transition.

## Manual results record

| Check | Desktop Chrome | Android Chrome | Notes |
| --- | --- | --- | --- |
| V01 Guest preview and Start → `/login` | pending | pending | |
| V02 Sign-in, attestation and idle Home_View | pending | pending | |
| V03 Split orientation by resizing | pending | n/a | |
| V04 Split orientation by rotation | n/a | pending | |
| V05 Safe areas and no scrolling at 360×640 and 640×360 | pending | pending | |
| V06 Full two-device Match | pending | pending | |
| V07 Switching effects during a Match | pending | pending | |
| V08 Secondary_Panel with Escape and focus return | pending | pending | |
| V09 Reduced motion | pending | pending | |

For each filled-in row, add to Notes: date, commit hash, Chrome version,
device model or OS, viewport or orientation, and network setup for V06 and V07.
