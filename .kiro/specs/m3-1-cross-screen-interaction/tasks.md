# Implementation Plan: M3.1 Cross-Screen Interaction

## Overview

Five groups, in the order of the design's Task Grouping: shared schema, channel setup, interaction session and controller wiring, Throw_Button and overlay, final checkpoint. Implementation is TypeScript and Svelte 5. Tasks run only the tests they add. The full verification suite runs once, in task 5.

## Tasks

- [ ] 1. Shared Fireball_Throw schema and validator
  - [ ] 1.1 Create `packages/shared/src/interaction.ts` and export it from `packages/shared/src/index.ts`
    - Add `INTERACTION_PROTOCOL_VERSION`, `INTERACTION_CHANNEL_LABEL`, `MAX_INTERACTION_MESSAGE_BYTES`, `fireballThrowSchema` (strict, reuses `matchIdSchema`), `FireballThrow`, `InteractionParseError`, `parseInteractionEvent` and `serializeInteractionEvent` as specified in the design
    - Check in this order: string type, size with `utf8ByteLength` before `JSON.parse`, JSON, `v`, `type`, strict schema
    - _Requirements: 2.1, 2.2, 2.3, 2.4_
  - [ ] 1.2 Write `packages/shared/src/interaction.test.ts`
    - Cover a valid event, a 1025-byte message rejected before `JSON.parse`, an unknown version, an unknown type, an extra field, and the serialize/parse round trip
    - Run only this test file
    - _Requirements: 2.3, 2.4, 2.5, 8.1_

- [ ] 2. Interaction_Channel setup in `apps/web/src/engines/rtc/peerConnection.ts`
  - Add optional `createDataChannel?` and `ondatachannel?` to `PeerConnectionLike`, and `onDataChannel?` to `PeerSessionOptions`
  - Offerer: after the two `addTransceiver` calls and before any `createOffer`, call `createDataChannel(INTERACTION_CHANNEL_LABEL, { ordered: true })` inside `try`, then call `onDataChannel(channel)`. A missing or throwing `createDataChannel` leaves video chat unaffected
  - Answerer: `pc.ondatachannel` passes on only the first channel with the expected label and closes any other. Leave `bindAnswererSenders` and the rest of the Answerer path unchanged
  - `close()` sets `pc.ondatachannel = null`
  - Do not modify `peerConnection.test.ts`. The existing mocks must compile unchanged
  - _Requirements: 1.1, 1.2, 1.3, 7.5_

- [ ] 3. Interaction session and chat-controller wiring
  - [ ] 3.1 Create `apps/web/src/engines/rtc/interaction.ts`
    - Implement `createInteractionSession` with the constants, types, snapshot, `attach`, `detach`, `setConnected`, `throwFireball` and `dispose` from the design
    - Apply the eight receive guards in design order. Log each discard reason once per Match, without message contents
    - Implement send gating (`available`, one Outgoing_Throw at a time, 16 KiB buffer limit with `bufferedamountlow`), `sendFailed` handling, and flight timers of `FIREBALL_FLIGHT_MS`
    - Catch every exception from channel APIs. Import nothing from Svelte or UI code
    - _Requirements: 1.2, 1.5, 2.4, 2.6, 3.4, 3.5, 4.1–4.8, 6.1, 6.2, 6.3, 7.1, 7.3, 7.4_
  - [ ] 3.2 Write `apps/web/src/engines/rtc/interaction.test.ts`
    - Use a mock channel and fake timers
    - Cover a stale Match ID, a duplicate `eventId`, a message from a detached channel, and `setConnected(false)` / `dispose` clearing flights, timers and handlers
    - Run only this test file
    - _Requirements: 4.2, 4.3, 4.4, 6.1, 6.3, 8.1_
  - [ ] 3.3 Wire the session into `apps/web/src/engines/rtc/chatController.ts`
    - Recreate the interaction session in `openPeer` when `spec.matchId` changes. Dispose it in `closePeer` for that Match and in `dispose()`
    - Fix the synchronous initialization race. The Offerer can call `onDataChannel` inside `createPeer()` before `peer = { token, session }` is assigned, while `isCurrent()` is still false. Buffer a channel that arrives before `createPeer` returns, tied to the local `token`, and attach it right after `peer` is assigned. After that, attach only if `isCurrent()`. Close a channel from a stale token, or one buffered when `createPeer` throws. Use `attach(null)` when the Peer_Connection has no `createDataChannel`
    - In `closeActivePeer`, call `interaction?.detach()` before `active.session.close()`
    - After each `dispatch` drain, call `interaction?.setConnected(state.kind === 'connected')`
    - On `sent` or `received`, set the polite announcement to "Fireball sent" or "Fireball received", then `publish()`
    - Add `interaction: InteractionSnapshot` to `ChatUiState`, with a frozen idle value when no session exists, and add `throwFireball()` to `ChatController`. Never route interaction traffic through `signaling.send` or `request`
    - _Requirements: 1.1, 1.4, 1.5, 1.6, 4.4, 5.7, 6.1, 6.2, 6.3, 7.1_
  - [ ] 3.4 Add one regression test to `apps/web/src/engines/rtc/chatController.test.ts`
    - Assert that an Offerer channel delivered synchronously during `createPeer` is attached to the new active session (the Throw_Button becomes available once it opens)
    - Assert that a channel delivered by a stale or replaced peer is rejected and closed
    - Run only this test file
    - _Requirements: 1.1, 1.4, 4.4_

- [ ] 4. Throw_Button, hint text and Fireball overlay
  - [ ] 4.1 Update `apps/web/src/features/chat/chatText.ts` and `apps/web/src/features/chat/homeView.fixture.ts`
    - Add the strings 'Throw Fireball', 'Interaction unavailable', 'Available while you are connected to a partner' and 'Fireball could not be sent', plus `describeThrowHint(kind, interaction)` as specified in the design
    - Add the `interaction` idle field and a `throwFireball` stub to the fixture so existing render tests compile
    - _Requirements: 3.3, 7.2, 7.3, 7.5_
  - [ ] 4.2 Create `apps/web/src/features/chat/FireballFlight.svelte`
    - Props `direction`, `from`, `to`, `stage`. On mount, compute panel centres relative to the stage as CSS variables
    - Use a CSS keyframe orb in the `FIREBALL_RENDER` colours from `engines/render/effects/fireballVisual.ts`, lasting 1200 ms and fading out. Do not change the M1 Fireball code
    - Under `prefers-reduced-motion: reduce`, show a static glow on the target panel that fades within 800 ms
    - Set `aria-hidden` and `pointer-events: none`
    - _Requirements: 5.1, 5.2, 5.4, 5.5, 5.6_
  - [ ] 4.3 Update `apps/web/src/features/chat/HomeView.svelte`
    - Give `.stage` `position: relative`. Bind the stage and both `.cell` elements. Render `{#key}` blocks for `ui.interaction.outgoing` and `ui.interaction.incoming` that show a `FireballFlight` while the value is non-null, inside `.stage` and outside the Composite_Canvas and mirrored preview
    - Add a Tester-only "Cross-screen" block with a `testing` tag to the Effect_Testing_Section. Include a `Throw Fireball` button with `aria-disabled={!ui.interaction.available}` and `aria-describedby="throw-hint"`, kept in the tab order, and the one-line hint from `describeThrowHint`. The button calls `lobby.controller?.throwFireball()` and leaves the Home_Effect unchanged
    - Use the idle `interaction` value in `guestUiState`. Leave layout, Control_Bar and Secondary_Panel otherwise unchanged
    - _Requirements: 3.1, 3.2, 3.3, 3.6, 5.1, 5.3, 5.8, 6.1, 7.2_

- [ ] 5. Final checkpoint and manual verification document
  - Create `docs/m3-1-manual-verification.md` with a checklist for two real devices, desktop Chrome primary: throws in both directions, both split orientations, Next and Stop mid-flight, Reduced_Motion, and a forced channel failure (`channel.close()` from DevTools) while video continues. Include a best-effort Android Chrome AR row and an ordinary Android Chrome video chat row. Leave the result fields empty and keep them separate from the automated results
  - Run the full verification once: the existing Vitest suites of `apps/web`, `apps/api` and `packages/shared`, the TypeScript type check, and the `apps/web` production build. Record the results honestly
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 1.3, 8.2, 8.3, 8.4_

## Notes

- There are no optional or property-based test tasks. The only tests are the two files from the design's Testing section and the single chatController regression test from task 3.4.
- Targeted tests run inside the tasks that add them. The full suite, type check and build run only in task 5.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "2"] },
    { "id": 2, "tasks": ["3.1"] },
    { "id": 3, "tasks": ["3.2", "3.3"] },
    { "id": 4, "tasks": ["3.4", "4.1", "4.2"] },
    { "id": 5, "tasks": ["4.3"] },
    { "id": 6, "tasks": ["5"] }
  ]
}
```
