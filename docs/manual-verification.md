# M1 manual verification: procedure and results record

Requirement 18. This document holds the real-device procedure for the M1
local AR playground, the results record, the gesture tuning record and the
Visual_Quality_Checklist.

## Status

**Not run.** No manual check has been run on a real device yet. Every row in
this document is "not verified". It contains no measurements and no ratings.

Rules for this record:

- Only results from real runs with a real camera count. The Playwright
  end-to-end tests (`pnpm test:e2e`) use Chromium's fake camera. They do not
  verify tracking, gestures or visual quality, and their results are never
  entered here.
- A row changes from "not verified" to "pass" or "fail" only after the check
  has been performed on the stated device and browser.
- Numbers (FPS, inference times, tracking rates) are copied only from a
  Diagnostics_Panel "Export JSON" file of the same run. Name the file in the
  Notes column.
- iOS Safari is best-effort. Its rows are labelled best-effort and an iOS
  failure does not block M1.
- When a check cannot be performed (for example no way to trigger the state),
  leave it "not verified" and say why in Notes.

## Setup

### Desktop Chrome

1. Install and fetch the model files as described in the README, then run
   `pnpm dev` at the repository root.
2. Open <http://localhost:5173/> in desktop Chrome. Camera access works on
   `localhost` without HTTPS.
3. Open the playground directly at <http://localhost:5173/playground>. It has
   no navigation link; enter the `/playground` URL in the address bar.
4. Record the Chrome version from `chrome://version` and the OS version.

### Android Chrome

1. Make the web dev server reachable from the phone over HTTPS as described in
   the README section "Mobile testing over HTTPS". Camera access needs HTTPS
   outside `localhost`.
2. Open the HTTPS address followed by `/playground` in Android Chrome (the
   playground has no navigation link).
3. Record the device model, Android version and the Chrome version from
   `chrome://version`.
4. For checks that need DevTools (request blocking, console), connect the
   phone over USB and use remote debugging from desktop Chrome at
   `chrome://inspect`.

### iOS Safari (best-effort)

Use the same HTTPS address as for Android Chrome. Record the iOS version.
Run whichever checks are possible and fill in the iOS Safari table, which is
labelled best-effort.

### Reading the app state

The playground shows its state in fixed places. The steps below refer to them
by these names:

- **Camera state**: the bold line in the **Camera** panel, one of `Idle`,
  `Requesting access`, `Active`, `Denied`, `Unavailable`, `Lost`, `Stopped`,
  or `Paused` while the tab is hidden. A message sits below it.
- **Tracking line**: below the camera state while the camera is on, for
  example `Effect: Spell. Hand tracked.`
- **Effect state line**: at the top of the **Controls** panel, for example
  `Fireball: ready. Shield: lowered.` or `Ghost: neutral.`
- **Gestures** panel: the gesture hint table for the Active_Effect, with the
  note "Gesture bindings are provisional until tuned on real devices."
- **Diagnostics** panel: hidden by default. Select the **Diagnostics** button
  to show or hide it. It contains the **Export JSON** button.

## Procedure

Run every check on desktop Chrome and Android Chrome. Unless a step says
otherwise, start from the playground with the camera `Active`. The default
Active_Effect is **Spell**. Each check ID matches a row in the results tables.

### Camera permission and lifecycle

**C01 Start camera, permission granted**

1. On a fresh load, check that the camera state is `Idle` and the message is
   "The camera is off. Start it to see your preview. Video stays on this
   device."
2. Select **Start camera**. Check that the state shows `Requesting access` and
   the browser asks for the camera only, not the microphone.
3. Allow. Check that the state is `Active`, the preview shows the camera and
   behaves like a mirror (raise your right hand, it appears on the right of
   the preview).
4. Rotate the phone or resize the desktop window. Check that the preview keeps
   its aspect ratio without stretching and the camera keeps running.

**C02 Permission denied**

1. Reset the camera permission for the site (site settings next to the
   address bar).
2. Select **Start camera** and choose Block (or Don't allow).
3. Check that the state is `Denied`, the message is "Camera access was denied.
   To re-enable it, open the site settings next to the address bar, set Camera
   to Allow for this site, then select Retry.", and **Retry camera** is shown.
4. Check that every button in the **Controls** panel is unavailable with the
   reason "Start the camera to use these controls."
5. Set Camera to Allow in the site settings, select **Retry camera**, and
   check that the state becomes `Active`.

**C03 Cancel a pending camera request**

1. Reset the camera permission so the browser prompts again.
2. Select **Start camera**. While the browser prompt is open, select
   **Cancel camera request**.
3. Check that the state is `Stopped`.
4. Answer the prompt with Allow. Check that the state stays `Stopped`, no
   preview appears and the browser's camera-in-use indicator (and the webcam
   light, if any) is off.

**C04 Stop camera**

1. With the camera `Active`, select **Stop camera**.
2. Check that the state is `Stopped` with the message "The camera is stopped
   and released.", the preview shows "Camera preview appears here." and
   **Start camera** is shown.
3. Check that the browser's camera-in-use indicator and the webcam light are
   off within a few seconds.
4. Open **Diagnostics** and check that **Capture** reads "Stopped: the camera
   is stopped".

**C05 Start again after stop**

1. Put an effect into a non-neutral state (for example **Summon fireball**),
   then select **Stop camera**.
2. Select **Start camera**. Check that the state becomes `Active` without a
   page reload and the effect state line is neutral (`Fireball: ready. Shield:
   lowered.` or `Ghost: neutral.`).

**C06 No camera found (desktop only)**

Disconnect or disable every camera, then select **Start camera**. Check that
the message is "No camera found. Connect a camera, then select Retry." and
**Retry camera** is shown.

**C07 Camera in use by another application**

Open the camera in another application that holds it exclusively, then select
**Start camera**. Check that the message is "The camera could not start. It
may be in use by another app or browser tab. Close the other app, then select
Retry." and **Retry camera** is shown. Some systems share the camera between
applications; if the playground starts normally, note that and leave the row
"not verified".

**C08 Camera lost (desktop only)**

With the camera `Active`, unplug the USB camera. Check that the state is
`Lost`, the message is "The camera stopped unexpectedly, for example because
it was disconnected. Select Retry to start it again." and **Retry camera** is
shown. Reconnect and select **Retry camera**.

**C09 Leave the playground**

With the camera `Active`, select **Back to start**. Check that the landing view
shows and the camera-in-use indicator and webcam light turn off.

### No hand or face in frame

**C10 No hand in frame (Spell)**

1. Keep both hands out of the frame. After the models load, check that the
   tracking line reads `Effect: Spell. No hand detected.`
2. Raise a hand. Check that it reads `Effect: Spell. Hand tracked.`
3. Summon a fireball with an open palm, then move the hand out of view. Check
   that the fireball fades out and the effect state line returns to
   `Fireball: ready.`
4. Select **Summon fireball** (a Manual_Sequence), then keep your hands out of
   view for several seconds. Check that the fireball stays at the lower centre
   of the frame and that **Charge fireball** and **Release fireball** still
   work.
5. Raise the Shield with the Shield gesture, then move the hand out of view.
   Check that the Shield lowers.

**C11 No face in frame (Ghost)**

1. Select **Ghost**. With your face out of frame, check that the tracking line
   reads `Effect: Ghost. No face detected.` Bring your face in and check
   `Effect: Ghost. Face tracked.`
2. Select **Toggle Ghost**, then move your face out of frame. Check that the
   face-anchored visuals fade out quickly (the target is within 300 ms) and a
   full-frame spectral grade remains, with nothing left at a stale position.
3. Bring your face back. Check that the face-anchored visuals fade back in
   without a jump.

### Effect switching

**C12 Switch effects**

1. In the **Effect** panel ("Choose one effect"), select **Ghost**, then
   **Spell**, with pointer or touch.
2. Repeat with the keyboard on desktop: Tab to the effect group and use the
   arrow keys.
3. For each switch check that only one effect is selected, the **Gestures** and
   **Controls** panels change to the new effect, the previous effect's visuals
   disappear, the camera keeps running, and the new effect starts neutral.
4. Transform Ghost (or summon a fireball and raise the Shield) before
   switching and check that the state is reset after switching back.
5. In **Diagnostics**, check that the **Face model** row reads "used by this
   effect" for Ghost and "not used by this effect" for Spell, and that the
   **Hand model** row reads "used by this effect" for both.

### Fallback_Controls

Run each control with pointer or touch, and on desktop also with the keyboard
(Tab, then Enter or Space). Unavailable buttons stay focusable, look dashed
and show a reason below them.

**C13 Toggle Ghost**

With **Ghost** active, select **Toggle Ghost**. Check `Ghost: transformed.`
and the transformation animates in. Select it again right away and check that
it is unavailable with "Wait a moment before toggling again." for a short
moment, then toggles back to `Ghost: neutral.`

**C14 Return to neutral**

With Ghost transformed, select **Return to neutral**. Check `Ghost: neutral.`
With Ghost neutral, check that the button is unavailable with "Ghost is
already neutral."

**C15 Summon fireball**

With **Spell** active and `Fireball: ready.`, select **Summon fireball**. Check
`Fireball: summoned.` and a fireball appears. Check that **Summon fireball** is
now unavailable with "A fireball is already summoned."

**C16 Charge fireball**

From `Fireball: summoned.`, select **Charge fireball**. Check
`Fireball: charging.` and the fireball grows in size and intensity. While
ready, check that **Charge fireball** shows "Summon a fireball first."

**C17 Release fireball**

From `Fireball: charging.`, select **Release fireball**. Check that the
fireball launches toward the upper centre, the line shows `Fireball: in
flight.`, then `Fireball: recharging.`, then `Fireball: ready.` During flight
and recharge check that the fireball buttons are unavailable with "The
fireball is in flight." and "The fireball is recharging." From
`Fireball: summoned.`, check that **Release fireball** shows "Charge the
fireball first."

**C18 Cancel fireball**

From `Fireball: summoned.` and again from `Fireball: charging.`, select
**Cancel fireball**. Check `Fireball: ready.` and the fireball fades out. While
ready, check "There is no fireball to cancel."

**C19 Toggle Shield**

Select **Toggle Shield**. Check `Shield: raised.` and the Shield animates in.
Select it again and check `Shield: lowered.` Raise it with the button, then
make and release the Shield gesture, and check that the button-raised Shield
stays up.

**C20 Controls without an active camera**

With the camera `Idle`, `Denied` or `Stopped`, check that every control is
unavailable with the shared reason "Start the camera to use these controls."

**C21 Controls without tracking models, and model retry**

1. Desktop: in DevTools, open Network request blocking and block
   `*/models/hand_landmarker.task`. Android: do the same through remote
   debugging at `chrome://inspect`.
2. Reload, open the playground and select **Start camera** with **Spell**.
3. Check that the tracking line reads "The hand tracking model could not be
   loaded. Gesture control is unavailable." and **Retry loading models** is
   shown.
4. Check that every Spell control still works (C15 to C19).
5. Repeat with **Ghost** and `*/models/face_landmarker.task` blocked; the line
   names the face model. Check that **Toggle Ghost** and **Return to neutral**
   still work and that the transformed Ghost shows the full-frame grade without
   face-anchored parts.
6. Remove the block and select **Retry loading models**. Check that the
   tracking line shows "Loading tracking models." and then the tracked or
   not-detected line.

### Gesture tuning

The gesture bindings and thresholds are provisional values in code. Tune them
on real cameras and record the outcome in the gesture tuning record below.

For each gesture, perform 10 deliberate attempts at a normal distance (about an
arm's length) in good light, then 10 in dim or back light. Count the attempts
that trigger the expected state change. Then spend one minute talking and
moving the hands naturally without trying to gesture, and count any unwanted
triggers.

**G01 Victory_Gesture (Ghost toggle)**: with **Ghost** active, hold a victory
sign. Check that Ghost toggles once per hold, and does not toggle again while
the sign is still held.

**G02 Open_Palm (Fireball summon)**: with **Spell** active, show an open palm.
Check `Fireball: summoned.` and the fireball follows the palm.

**G03 Fist (Fireball charge)**: from summoned, close the hand into a fist.
Check `Fireball: charging.` and visible growth.

**G04 Open_Palm again (Fireball release)**: from charging, open the palm.
Check that exactly one fireball is cast per sequence.

**G05 Shield_Pose (Shield)**: hold four fingers up with the thumb tucked in.
Check `Shield: raised.` while held and `Shield: lowered.` shortly after
releasing. Check that the pose does not summon a fireball and that an open
palm does not raise the Shield.

**G06 Two hands**: summon with one hand, then bring the second hand into view
with an open palm or fist. Check that only the first hand drives the fireball.

### Backgrounding the tab

**C22 Hidden tab and return**

1. With the camera `Active`, put a fireball in `summoned` or transform Ghost.
2. Desktop: switch to another tab for at least 10 seconds. Android: switch to
   another app or tab for at least 10 seconds.
3. Return. Check that the notice "Rendering and tracking were paused while the
   tab was hidden." appears with **Dismiss notice**, the camera state is
   `Active`, rendering and tracking resume, no gesture fires by itself on
   return, and the **Quality tier** in **Diagnostics** did not change because
   of the pause.
4. Desktop: while the tab is hidden, check that the camera-in-use indicator
   stays on (the camera is not stopped by hiding the tab).
5. Android Chrome may stop the camera when the app goes to the background. If
   the state is `Lost` on return, record that in Notes, select **Retry
   camera** and check that it recovers.

### Rendering and tracking failures

**C23 WebGL not supported (desktop only)**

1. Start Chrome with WebGL disabled in a separate profile, for example
   `google-chrome --disable-webgl --user-data-dir=/tmp/josschat-nowebgl`.
   Check in `chrome://gpu` that WebGL is reported as disabled; if it is not,
   leave the row "not verified".
2. Open the playground and select **Start camera**. Check that the message
   "WebGL not supported. This browser or device cannot show the camera
   preview and effects." is shown.

**C24 WebGL context loss (desktop only)**

This simulates a context loss through the `WEBGL_lose_context` extension on a
real device; say so in Notes.

1. With the camera `Active`, run in the DevTools console:

   ```js
   const ext = document.querySelector('.preview canvas').getContext('webgl2').getExtension('WEBGL_lose_context');
   ext.loseContext();
   ```

   Check that "Rendering stopped because the graphics context was lost.
   Trying to recover. The camera stays on." is shown and announced, that the
   camera state stays `Active` and that the effect buttons are disabled with
   "Rendering is recovering. These controls return when the preview is back."
2. Run `ext.restoreContext();` within 5 seconds. Check that rendering resumes,
   the recovery message disappears and the effect buttons work again.
3. Reload, repeat step 1 and do not restore. After about 5 seconds check that
   "Rendering failed. The graphics context could not be restored. Select
   Retry rendering to try again, or reload the page." is shown with a
   **Retry rendering** button. Select it and check that the preview and
   effects render again without the camera restarting (no new permission
   prompt, camera state stays `Active`).

**C25 Tracking failure**

When the tracking stage throws, the app shows "Tracking stopped after an
unexpected error. Gesture control is unavailable; the effect buttons still
work." and a **Restart tracking** button. There is no known way to trigger
this state from the UI. Leave the row "not verified" unless it happens during
a run; if it does, record what led to it, check that the effect buttons still
work, and select **Restart tracking**.

### Diagnostics

**C26 Diagnostics panel and export**

1. Check that the **Diagnostics** panel is collapsed on load.
2. Before starting the camera, open it and check that values read "not
   measured" rather than numbers.
3. Start the camera and wait 10 seconds. Check that **Render rate**,
   **Hand tracking rate**, **Hand inference time**, **Hand delegate**,
   **Camera resolution** and **Quality tier** show values, and that Face rows
   show values with **Ghost** active.
4. Select **Export JSON**. Check the message "Saved
   josschat-diagnostics-YYYYMMDD-HHMMSS.json to this device." and that the file
   exists. Name the file in Notes. Copy numbers into this record only from
   such a file.

## Results record

Fill in Device (model and OS version), Browser version and Date (YYYY-MM-DD)
for every row you run, and set Result to "pass" or "fail". Leave rows you did
not run as they are.

### Desktop Chrome

| ID | Check | Device | Browser version | Date | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| C01 | Start camera, permission granted | not recorded | not recorded | not recorded | not verified | |
| C02 | Permission denied | not recorded | not recorded | not recorded | not verified | |
| C03 | Cancel a pending camera request | not recorded | not recorded | not recorded | not verified | |
| C04 | Stop camera | not recorded | not recorded | not recorded | not verified | |
| C05 | Start again after stop | not recorded | not recorded | not recorded | not verified | |
| C06 | No camera found | not recorded | not recorded | not recorded | not verified | |
| C07 | Camera in use by another application | not recorded | not recorded | not recorded | not verified | |
| C08 | Camera lost | not recorded | not recorded | not recorded | not verified | |
| C09 | Leave the playground | not recorded | not recorded | not recorded | not verified | |
| C10 | No hand in frame (Spell) | not recorded | not recorded | not recorded | not verified | |
| C11 | No face in frame (Ghost) | not recorded | not recorded | not recorded | not verified | |
| C12 | Switch effects | not recorded | not recorded | not recorded | not verified | |
| C13 | Fallback_Control: Toggle Ghost | not recorded | not recorded | not recorded | not verified | |
| C14 | Fallback_Control: Return to neutral | not recorded | not recorded | not recorded | not verified | |
| C15 | Fallback_Control: Summon fireball | not recorded | not recorded | not recorded | not verified | |
| C16 | Fallback_Control: Charge fireball | not recorded | not recorded | not recorded | not verified | |
| C17 | Fallback_Control: Release fireball | not recorded | not recorded | not recorded | not verified | |
| C18 | Fallback_Control: Cancel fireball | not recorded | not recorded | not recorded | not verified | |
| C19 | Fallback_Control: Toggle Shield | not recorded | not recorded | not recorded | not verified | |
| C20 | Controls without an active camera | not recorded | not recorded | not recorded | not verified | |
| C21 | Controls without tracking models, and model retry | not recorded | not recorded | not recorded | not verified | |
| G01 | Gesture: Victory_Gesture (Ghost toggle) | not recorded | not recorded | not recorded | not verified | |
| G02 | Gesture: Open_Palm (Fireball summon) | not recorded | not recorded | not recorded | not verified | |
| G03 | Gesture: Fist (Fireball charge) | not recorded | not recorded | not recorded | not verified | |
| G04 | Gesture: Open_Palm again (Fireball release) | not recorded | not recorded | not recorded | not verified | |
| G05 | Gesture: Shield_Pose (Shield) | not recorded | not recorded | not recorded | not verified | |
| G06 | Gesture: two hands | not recorded | not recorded | not recorded | not verified | |
| C22 | Hidden tab and return | not recorded | not recorded | not recorded | not verified | |
| C23 | WebGL not supported | not recorded | not recorded | not recorded | not verified | |
| C24 | WebGL context loss (simulated) | not recorded | not recorded | not recorded | not verified | |
| C25 | Tracking failure | not recorded | not recorded | not recorded | not verified | No known UI trigger. |
| C26 | Diagnostics panel and export | not recorded | not recorded | not recorded | not verified | |

### Android Chrome

C06, C08, C23 and C24 are desktop-only and have no Android rows.

| ID | Check | Device | Browser version | Date | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| C01 | Start camera, permission granted | not recorded | not recorded | not recorded | not verified | |
| C02 | Permission denied | not recorded | not recorded | not recorded | not verified | |
| C03 | Cancel a pending camera request | not recorded | not recorded | not recorded | not verified | |
| C04 | Stop camera | not recorded | not recorded | not recorded | not verified | |
| C05 | Start again after stop | not recorded | not recorded | not recorded | not verified | |
| C07 | Camera in use by another application | not recorded | not recorded | not recorded | not verified | |
| C09 | Leave the playground | not recorded | not recorded | not recorded | not verified | |
| C10 | No hand in frame (Spell) | not recorded | not recorded | not recorded | not verified | |
| C11 | No face in frame (Ghost) | not recorded | not recorded | not recorded | not verified | |
| C12 | Switch effects | not recorded | not recorded | not recorded | not verified | |
| C13 | Fallback_Control: Toggle Ghost | not recorded | not recorded | not recorded | not verified | |
| C14 | Fallback_Control: Return to neutral | not recorded | not recorded | not recorded | not verified | |
| C15 | Fallback_Control: Summon fireball | not recorded | not recorded | not recorded | not verified | |
| C16 | Fallback_Control: Charge fireball | not recorded | not recorded | not recorded | not verified | |
| C17 | Fallback_Control: Release fireball | not recorded | not recorded | not recorded | not verified | |
| C18 | Fallback_Control: Cancel fireball | not recorded | not recorded | not recorded | not verified | |
| C19 | Fallback_Control: Toggle Shield | not recorded | not recorded | not recorded | not verified | |
| C20 | Controls without an active camera | not recorded | not recorded | not recorded | not verified | |
| C21 | Controls without tracking models, and model retry | not recorded | not recorded | not recorded | not verified | |
| G01 | Gesture: Victory_Gesture (Ghost toggle) | not recorded | not recorded | not recorded | not verified | |
| G02 | Gesture: Open_Palm (Fireball summon) | not recorded | not recorded | not recorded | not verified | |
| G03 | Gesture: Fist (Fireball charge) | not recorded | not recorded | not recorded | not verified | |
| G04 | Gesture: Open_Palm again (Fireball release) | not recorded | not recorded | not recorded | not verified | |
| G05 | Gesture: Shield_Pose (Shield) | not recorded | not recorded | not recorded | not verified | |
| G06 | Gesture: two hands | not recorded | not recorded | not recorded | not verified | |
| C22 | Hidden tab and return | not recorded | not recorded | not recorded | not verified | |
| C25 | Tracking failure | not recorded | not recorded | not recorded | not verified | No known UI trigger. |
| C26 | Diagnostics panel and export | not recorded | not recorded | not recorded | not verified | |

### iOS Safari (best-effort)

Every row in this table is best-effort. C06, C08, C23 and C24 have no iOS
rows. C21 needs Web Inspector from a Mac instead of `chrome://inspect`.

| ID | Check | Device | Browser version | Date | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| C01 | Start camera, permission granted (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C02 | Permission denied (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C03 | Cancel a pending camera request (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C04 | Stop camera (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C05 | Start again after stop (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C07 | Camera in use by another application (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C09 | Leave the playground (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C10 | No hand in frame (Spell) (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C11 | No face in frame (Ghost) (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C12 | Switch effects (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C13 | Fallback_Control: Toggle Ghost (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C14 | Fallback_Control: Return to neutral (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C15 | Fallback_Control: Summon fireball (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C16 | Fallback_Control: Charge fireball (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C17 | Fallback_Control: Release fireball (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C18 | Fallback_Control: Cancel fireball (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C19 | Fallback_Control: Toggle Shield (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C20 | Controls without an active camera (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C21 | Controls without tracking models, and model retry (best-effort) | not recorded | not recorded | not recorded | not verified | |
| G01 | Gesture: Victory_Gesture (Ghost toggle) (best-effort) | not recorded | not recorded | not recorded | not verified | |
| G02 | Gesture: Open_Palm (Fireball summon) (best-effort) | not recorded | not recorded | not recorded | not verified | |
| G03 | Gesture: Fist (Fireball charge) (best-effort) | not recorded | not recorded | not recorded | not verified | |
| G04 | Gesture: Open_Palm again (Fireball release) (best-effort) | not recorded | not recorded | not recorded | not verified | |
| G05 | Gesture: Shield_Pose (Shield) (best-effort) | not recorded | not recorded | not recorded | not verified | |
| G06 | Gesture: two hands (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C22 | Hidden tab and return (best-effort) | not recorded | not recorded | not recorded | not verified | |
| C25 | Tracking failure (best-effort) | not recorded | not recorded | not recorded | not verified | No known UI trigger. |
| C26 | Diagnostics panel and export (best-effort) | not recorded | not recorded | not recorded | not verified | |

## Gesture tuning record

Current values from `apps/web/src/engines/gestures/constants.ts` and
`apps/web/src/engines/effects/ghost.ts`. They are provisional code values, not
measurements. If tuning changes a value, change it in code and record the old
value, the new value and the runs that justify it here.

| Constant | Current value (provisional) | Tuned value | Supporting runs |
| --- | --- | --- | --- |
| `GESTURE.ENTER_THRESHOLD` (all poses) | 0.6 | not tuned | none |
| `GESTURE.EXIT_THRESHOLD` (all poses) | 0.4 | not tuned | none |
| `GESTURE.MIN_HOLD_MS` | 180 | not tuned | none |
| `GESTURE.EXIT_HOLD_MS` | 120 | not tuned | none |
| `GESTURE.LOSS_GRACE_MS` | 400 | not tuned | none |
| `GHOST.TOGGLE_COOLDOWN_MS` | 400 | not tuned | none |
| `SHIELD_POSE_BINDING` | `fourFingersThumbTucked` | not tuned | none |

**Shield binding status:** provisional and untuned (Requirement 10.4).

Per-gesture tallies, one row per device and browser:

| Gesture | Device | Browser version | Date | Good light (hits / 10) | Dim or back light (hits / 10) | Unwanted triggers in 1 min | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Victory_Gesture | not recorded | not recorded | not recorded | not recorded | not recorded | not recorded | not verified | |
| Open_Palm (summon) | not recorded | not recorded | not recorded | not recorded | not recorded | not recorded | not verified | |
| Fist (charge) | not recorded | not recorded | not recorded | not recorded | not recorded | not recorded | not verified | |
| Open_Palm (release) | not recorded | not recorded | not recorded | not recorded | not recorded | not recorded | not verified | |
| Shield_Pose | not recorded | not recorded | not recorded | not recorded | not recorded | not recorded | not verified | |

## Visual_Quality_Checklist

Rate each Effect on desktop Chrome and Android Chrome with a real camera
(Requirements 18.8, 18.9, 19). iOS Safari rows are best-effort.

### Criteria

- **Ghost**: a face-anchored transformation that follows head position, scale
  and rotation; an animated spectral aura; a smooth transition between neutral
  and transformed; when the face is lost, the face-anchored parts fade out and
  a full-frame spectral grade remains, then fade back in without a jump.
- **Fireball**: an animated flame core; visible energy build-up while
  charging; embers; a projectile trail during flight.
- **Shield**: a translucent energy field; animated surface detail; smooth
  raise and lower transitions.
- **All Effects**: original procedural look, no placeholder shapes, generic
  glowing circles, emoji or stock assets; still clearly recognisable at every
  lowered Quality_Tier and under Reduced_Motion.

### Conditions

The Quality_Tiers come from `QUALITY_TIERS` in
`apps/web/src/engines/quality/qualityController.ts`, from highest to lowest.
The **Quality tier** row in **Diagnostics** shows the active tier by the label
in brackets.

| Quality_Tier | Diagnostics label | What it changes (provisional values) |
| --- | --- | --- |
| `high` | High | Face 15 Hz, hand 30 Hz, render scale 1.0, full effect detail |
| `reducedCadence` | Reduced tracking cadence | Face 10 Hz, hand 20 Hz |
| `reducedResolution` | Reduced render resolution | Render scale 0.75 |
| `reducedEffects` | Reduced effect quality | Fewer embers, aura ribbons and noise octaves |
| `low` | Low | Face 8 Hz, hand 15 Hz, render scale 0.5, minimum effect detail |

The playground has no control to pick a Quality_Tier; the Quality_Controller
changes tiers automatically when the render rate stays low. To reach lower
tiers on desktop, apply CPU throttling in the DevTools Performance panel
(for example 6x slowdown) and wait until **Quality tier** shows the tier.
Remove the throttle to let it recover. On a phone the tier depends on the
device. If a tier cannot be reached, leave its rows "not verified" and say so
in Notes. Name the Diagnostics export that shows the tier in Notes.

For Reduced_Motion, turn on the operating system setting (Windows: Animation
effects off; macOS: Reduce motion; Android: Remove animations; iOS: Reduce
Motion) and check the Effect at the tier that is active. Note in Notes if the
DevTools `prefers-reduced-motion` emulation was used instead of the OS
setting.

### Ghost

| Condition | Platform | Device | Browser version | Date | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| High | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced tracking cadence | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced render resolution | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced effect quality | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Low | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced_Motion | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| High | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced tracking cadence | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced render resolution | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced effect quality | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Low | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced_Motion | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| High | iOS Safari (best-effort) | not recorded | not recorded | not recorded | not verified | |
| Reduced_Motion | iOS Safari (best-effort) | not recorded | not recorded | not recorded | not verified | |

### Fireball

| Condition | Platform | Device | Browser version | Date | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| High | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced tracking cadence | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced render resolution | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced effect quality | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Low | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced_Motion | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| High | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced tracking cadence | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced render resolution | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced effect quality | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Low | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced_Motion | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| High | iOS Safari (best-effort) | not recorded | not recorded | not recorded | not verified | |
| Reduced_Motion | iOS Safari (best-effort) | not recorded | not recorded | not recorded | not verified | |

### Shield

| Condition | Platform | Device | Browser version | Date | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| High | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced tracking cadence | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced render resolution | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced effect quality | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Low | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced_Motion | Desktop Chrome | not recorded | not recorded | not recorded | not verified | |
| High | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced tracking cadence | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced render resolution | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced effect quality | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Low | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| Reduced_Motion | Android Chrome | not recorded | not recorded | not recorded | not verified | |
| High | iOS Safari (best-effort) | not recorded | not recorded | not recorded | not verified | |
| Reduced_Motion | iOS Safari (best-effort) | not recorded | not recorded | not recorded | not verified | |

## Playground cross-screen Fireball and Gesture mode (local demo)

The Playground at `/playground` now has two panels showing the same local
camera stream, a **Gesture mode** switch (secret combo and Ghost toggle, as on
Home) and a **Cross-screen** section with **Throw Fireball** and **Receive
Fireball**. Everything is local: no network, DataChannel, auth or matchmaking.
It uses a local flight flow (`features/playground/localThrow.ts`), not the
M3.1 `InteractionSession`, because that session needs an `RTCDataChannel`.

Not verified in a browser or on a device by the task that added it. Only
jsdom unit and component tests ran. Check by hand in desktop Chrome and
Android Chrome:

1. Start the camera. The second panel shows the same picture (unmirrored) and
   the browser asks for the camera once.
2. Press **Throw Fireball** without a camera and with one. The flame flies from
   the left/top panel to the second panel, then the button is enabled again.
3. Press **Receive Fireball**. The flame flies from the second panel back.
4. Turn **Gesture mode** on, run the combo, and confirm the flight replaces the
   in-canvas projectile. Turn it off and confirm Ghost/Spell still work.
5. With reduced motion enabled in the OS, confirm flights show the CSS glow
   without the WebGL flame, and tab/screen-reader checks (focus ring, status
   announcements) work.
6. Portrait and landscape layouts: both panels visible, flights land on the
   second panel, no horizontal scroll.
7. Stop the camera, reload and leave the page mid-flight: nothing stays
   running, and the second panel returns to its placeholder.

The flame shader on real WebGL, real hand-tracking combo release, layout on
real devices and DevTools network inspection were not checked.
