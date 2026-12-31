# M7.1 manual verification: procedure and results record
Task 5 of the M7.1 Fireball Impact spec (`.kiro/specs/m7-1-fireball-impact/`).
## Status
**Manual checks: not run.** Every result below is "pending". Automated tests
cover the trigger, cancellation, timing and cleanup paths (see "Automated
coverage"). They cannot judge how the fire looks, whether it flashes, or how
it performs on real GPUs; jsdom has no WebGL and the e2e runs use software
rendering.
Rules for this record:
- Only runs in real browsers on real devices count.
- Every entry records device, browser version, date, check and result.
- Never record frame times or GPU load without measuring them; never paste
  passwords, session cookies, SDP or ICE candidates into this document.
## Setup
- Playground: `pnpm dev`, `http://localhost:5173/playground`, Start camera.
- Match: two tester accounts in two desktop Chrome windows or profiles on
  `http://localhost:5173/`. Start both and wait for "Connected".
## Checks
| ID | Check | Expected | Result |
| --- | --- | --- | --- |
| I01 | Playground: Throw Fireball. | When the flight arrives, a short burst at the second panel's centre and flames rising from its bottom quarter; gone after about 2.5 s. | pending |
| I02 | Playground: Receive Fireball. | The Impact plays on the camera preview panel instead. | pending |
| I03 | Watch several Impacts. | Flames vary in height, shape, movement and embers; no repetitive flashing; colours run from deep red through orange to a pale core without heavy glow. | pending |
| I04 | Resize the window to a tall portrait and a wide landscape panel. | Burst and heat ring stay round; flames keep their shape and stay in the bottom 25–30%. | pending |
| I05 | Throw and receive so both panels show an Impact. | Both play independently. | pending |
| I06 | Throw again while an Impact plays on the same panel. | The new Impact replaces the running one and plays its full 2.5 s. | pending |
| I07 | Stop the camera mid-flight; also hide the tab mid-flight. | No Impact appears; running Impacts disappear. | pending |
| I08 | Turn on the OS reduced-motion setting and throw. | A static glow at the panel bottom that fades within 1 s; no burst or rising flames. | pending |
| I09 | Match: throw with the button and with the gesture combo. | Both sides see the Impact on the receiving person's panel: the sender on the remote panel, the receiver on their local panel. | pending |
| I10 | Match: both throw at the same time. | Each side shows two independent Impacts. | pending |
| I11 | Match: press Next or let the partner leave during an Impact. | The Impact disappears; the next Match's first throw shows an Impact. | pending |
| I12 | Match: look at the received video while your own Impact plays. | The partner never sees your Impact in your video; it is not in the transmitted stream. | pending |
| I13 | Match: chat, gestures, Report and Block during Impacts. | All behave as before. | pending |
| I14 | Desktop Chrome on a mid-range laptop (e.g. the T480s): watch the frame rate during Impacts. | No visible stutter in the video or flight. Record measured numbers only. | pending |
## Results
| Date | Device | Browser | Checks | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| | | | | | |
## Automated coverage (not manual results)
- `engines/rtc/interaction.test.ts`, `chatController.test.ts`, `features/playground/localThrow.test.ts`: landed ids set only on completion; no landing after cancellation, Match end, pause, camera stop or dispose; separate directions; `matchId:id` and `local:id` keys; a new Match keys a reused id differently.
- `features/chat/impactTrigger.test.ts`: one Impact per key, the mount key consumed, no replay after republish or reconnect, the first landing of a new Match fires.
- `engines/render/impactFire.test.ts`: envelope, burst under 400 ms, flicker within ±10% and below 3 Hz, aspect mapping with equal burst radius on both axes, one loop for two sinks, at most two sinks, fallback, context loss, no per-frame allocation (fake backend; the shader itself is not run).
- `features/chat/FireballImpact.svelte.test.ts`: 2.5 s lifetime, cleanup on destroy, reduced-motion glow, CSS fallback.
- `features/chat/homeImpact.render.test.ts`, `features/playground/Playground.crossScreen.test.ts`: both panels at once, replacement without a stale timer removing the new Impact, no replay, camera stop and Paused_State cancellation, removal on Match end.
- `e2e/fireballImpact.spec.ts` (FAKE camera, models SIMULATED as failed): a Playground throw shows an Impact after the flight that ends after about 2.5 s; a camera stop mid-flight shows none.
