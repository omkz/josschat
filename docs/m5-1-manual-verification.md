# M5.1 manual verification: procedure and results record

Task 6 of the M5.1 AR face filters spec (`.kiro/specs/m5-1-ar-face-filters/`).
This document holds the manual procedure for the Sunglasses face filter:
alignment, occlusion, face loss, Ghost interplay, the partner's view, and
camera stop and restart.

## Status

**Manual checks: not run.** Every result below is "pending". Automated tests
cover the code paths only (see "Automated coverage"); none of them shows a
real face, so they cannot confirm alignment or occlusion.

Rules for this record:
- Only runs with a real camera and a real face count.
- A row changes from "pending" to "pass" or "fail" only after the check was
  performed on the stated device and browser.
- Every entry records device, browser version, date, check and result.
- Never paste passwords, session cookies, SDP, ICE candidates or other
  secrets into this document.

## Setup

1. `pnpm dev`, then open `http://localhost:5173/playground` in Chrome on a
   desktop or laptop. For the Match checks, sign in two tester accounts in two
   browsers or profiles and open `/`.
2. Start the camera. Face the camera in even light at about arm's length.
3. Playground: select **Sunglasses** under "Face filter". Home: open
   **Settings** and select **Sunglasses** under "Face filter".

The sunglasses proportions, the head depth of the occluder (`HEAD_DEPTH`
0.9 head units) and the occluder bias are PROVISIONAL and are tuned from
these checks (`engines/render/effects/sunglassesVisual.ts`).

## Checks

| ID | Check | Expected | Result |
| --- | --- | --- | --- |
| F01 | Look straight at the camera. | Lenses centred on the eyes, frame top near the eyebrows, bridge on the nose, no gap or clipping at the cheeks. | pending |
| F02 | Turn the head slowly left and right, about 60°. | Glasses follow without lag that is visible at a slow turn. The far temple arm disappears behind the head; the near arm stays visible along the side of the head. | pending |
| F03 | Tilt the head sideways (roll) and nod (pitch). | Glasses follow roll and pitch; lenses stay over the eyes. | pending |
| F04 | Move closer to and farther from the camera. | Glasses scale with the face. | pending |
| F05 | Hold still for 10 s. | No visible jitter of the glasses. | pending |
| F06 | Cover the face with a hand, or leave the frame, then return at a different position. | Glasses hide while the face is lost and reappear at the new position without sliding from the old one. | pending |
| F07 | Home Gesture_Mode: Victory_Gesture to transform into Ghost, then again to return. | Glasses hide while Ghost is transformed and return after. Fireball and Shield behave as without a filter. | pending |
| F08 | Turn Gesture tracking off in Home Settings with Sunglasses on. | Glasses keep tracking the face; gestures stop. | pending |
| F09 | Stop the camera, then start it again. | Glasses are gone while stopped and back with Sunglasses still selected after the restart. | pending |
| F10 | In a connected Match, switch Off, Sunglasses, Off. | The partner's video never freezes or reconnects; the partner sees the glasses on the unmirrored video. | pending |
| F11 | Reduced motion on in the OS. | Glasses appear and disappear without animation. | pending |
| F12 | Diagnostics panel with Sunglasses on and Gesture_Mode idle. | Face tracking rate shown; hand tracking unchanged from Off. | pending |

## Results

| Date | Device | Browser | Checks | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

## Automated coverage (not manual results)

- `sunglassesPose.test.ts`: pose from synthetic landmarks (roll, yaw, pitch, scale) and rejection of invalid or degenerate landmarks.
- `sunglassesVisual.test.ts`: visibility rules, depth-only occluder drawn before the glasses, skirt behind the face, stale and failed topology loads, buffer reuse and disposal.
- `faceFilters.test.ts`, `FaceFilterPicker.svelte.test.ts`, `homeView.render.test.ts`: registry, the isolated filter switcher, the pickers and their states.
- `orchestrator.test.ts`: model lists for every filter, effect and tracking combination, release on camera stop and restore on restart, failure isolation and retry with the same filter.
- `e2e/faceFilterPicker.spec.ts`: the Playground picker with a FAKE camera and SIMULATED model failure.
- `e2e/m2/faceFilterDuringMatch.spec.ts`: switching filters during a MOCK MEDIA Match keeps the partner's frames arriving on the same track.
