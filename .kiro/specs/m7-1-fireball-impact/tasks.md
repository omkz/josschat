# Implementation Plan: M7.1 Fireball Impact

## Overview

Implementation checklist for `design.md`; see the design for parameters and behaviour. Work happens on `staging` only. Paths are under `apps/web/src`. Each task runs its own and the touched modules' tests; full suites run in task 5.

## Tasks

- [ ] 1. Landed signal, cancellation and trigger
  - [ ] Add `landedOutgoing` and `landedIncoming` to `InteractionSnapshot`, set in the flight-completion timers only.
  - [ ] Add `cancelFlights()` to the interaction session.
  - [ ] Add `landedOutgoing` to the controller's local flight. Call `cancelFlights()` and clear the local flight on camera stop and the Paused_State.
  - [ ] Add `landedOutgoing`, `landedIncoming` and `cancel()` to `localThrow`. Call `cancel()` on camera stop and the Paused_State.
  - [ ] Add `features/chat/impactTrigger.ts` (`createImpactTrigger`), keyed by `matchId:id` or `local:id`.
  - [ ] Tests:
    - landing on completion only;
    - no landing after Match end, pause, camera stop or dispose;
    - separate directions;
    - no replay after re-renders or a reconnect;
    - the first landing of a new Match fires even with a reused id.
  - _Requirements: 1.1, 1.5, 2, 4.1_

- [ ] 2. Impact fire renderer
  - [ ] Add `engines/render/impactFire.ts`: the hub modelled on `flightFlame.ts`, plus pure envelope, burst and flicker functions.
  - [ ] Add `engines/render/impactFireBackend.ts`: the Three.js quad and the fire shader, with aspect correction for the flames, embers, burst and heat ring.
  - [ ] Pass `uAspect` per sink and switch to the CSS fallback on backend failure.
  - [ ] Tests with a fake backend:
    - the shared loop and its stop on the last detach;
    - the fallback;
    - the envelope, burst and flicker bounds;
    - aspect per sink, with the burst radius equal on both axes;
    - no per-frame allocation.
  - _Requirements: 1.2, 1.3, 1.6_

- [ ] 3. FireballImpact component
  - [ ] Add `features/chat/FireballImpact.svelte`: the clipped overlay with its own 2.5 s timer, attaching its sink on mount and detaching it on finish and destroy.
  - [ ] Add the reduced-motion glow and the no-WebGL fallback.
  - [ ] Tests: lifetime, cleanup, reduced motion and the fallback.
  - _Requirements: 1.3, 3, 4.1_

- [ ] 4. View wiring
  - [ ] HomeView: mount an Impact on the remote panel from `landedOutgoing` and on the local panel from `landedIncoming`, each with its own trigger.
  - [ ] Playground: the same, from `localThrow`.
  - [ ] Remove Impacts on Match end, Next, camera stop, the Paused_State and dispose.
  - [ ] Render tests:
    - both panels at once;
    - replacement on the same panel;
    - no impact after a cancelled flight;
    - no replay on snapshot republish.
  - _Requirements: 1.1, 1.4, 2, 4_

- [ ] 5. Verification
  - [ ] E2E (fake camera): a Playground throw shows an Impact that is gone after about 2.5 s, and a camera stop mid-flight shows none.
  - [ ] Run `test`, `typecheck` and `build`, and the M1 and M2 e2e projects.
  - [ ] Add `docs/m7-1-manual-verification.md` with the manual checks pending.
  - _Requirements: 1–4_
