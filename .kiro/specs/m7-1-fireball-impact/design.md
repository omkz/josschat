# Design Document

## Overview

An Impact is a DOM overlay in the target panel, triggered by a "landed" signal only a completed flight sets, drawn by one shader on one shared WebGL surface.

## Landed signal (Requirements 1.1, 1.5)

Each flight source gains a landed id, set only in the timer callback that completes a flight:

- **`InteractionSnapshot`:** `landedOutgoing` and `landedIncoming`. `clearOutgoing` and `clearIncoming` (Match end, Paused_State, dispose) never set them.
- **Controller local flight:** `landedOutgoing`.
- **Playground `localThrow`:** `landedOutgoing` and `landedIncoming`.

The views mount one `FireballImpact` per panel, keyed by its landed id: the remote panel by `landedOutgoing`, the local panel by `landedIncoming`.
- A new id replaces that panel's Impact; the panels are independent (Requirement 1.4).
- Match end, Next and camera stop reset the snapshot or local state, unmounting the Impacts (Requirement 4.1).

## Safeguards

- **Camera stop and Paused_State:** in Home and the Playground, both explicitly cancel pending flights without landing them: `cancelFlights()` on the interaction session, the controller's local flight and `localThrow`. Running Impacts are removed too.
- **No replay:** a pure `createImpactTrigger()` per panel fires once per landed key (`matchId:id`, or `local:id`). The key present when a view mounts or reconnects counts as consumed, so UI updates, a reconnect that keeps the session, and a new Match reusing an id never replay an Impact.
- **Aspect ratio:** each sink passes its panel's `width / height` as `uAspect`. The shader scales noise and ember coordinates by it, so flames keep their shape on any panel, while the surface stays 256×192 px.

## FireballImpact (`features/chat/FireballImpact.svelte`)

- **Layout:** a `pointer-events: none` layer clipped to the target cell, never in the Composite_Canvas.
- **Lifetime:** its own 2.5 s timer, independent of the flight (Requirement 1.3). `onDestroy` clears the timer and detaches its sink.
- **Reduced_Motion:** a CSS glow at the panel bottom that fades over 1 s (Requirement 3).
- **No WebGL:** slow-moving CSS gradients.

## Impact fire (`engines/render/impactFire.ts`, `impactFireBackend.ts`)

### Hub

Pure, modelled on `flightFlame.ts`; the backend is a Three.js quad with a `ShaderMaterial` on an alpha renderer.
- **Sharing:** one lazy backend and one `requestAnimationFrame` loop, running only while sinks are attached.
- **Sinks:** each Impact has a 2D canvas; per frame the 256×192 surface renders once per sink at its own time and is copied with `drawImage`.

### Shader (Requirement 1.6)

- **Flames:** domain-warped fbm advected upward in the bottom 25–30% of the panel.
- **Variation:** a per-column height profile from low-frequency noise, drifting turbulence, and a per-Impact random seed.
- **Embers:** about 24 hashed sparks rising with jitter, each with its own lifetime.
- **Burst:** a radial flare and heat ring at the panel centre (the arrival point), starting with the flames and gone within 400 ms.
- **Palette:** the `FIREBALL_RENDER` colours, mapped by flame temperature from deep red at the edges through orange to a pale yellow core. Additive glow is limited to the burst and the ember cores (Requirement 1.2).
- **Envelope:** a 250 ms rise, a hold, then a fade from 2.0 s to 2.5 s.
- **No flashing:** brightness flicker stays within ±10% and below 3 Hz.

### Performance

At most two sinks, a fixed resolution ignoring `devicePixelRatio`, no per-frame allocation, and a lazily created context.

## Error handling

A backend failure switches to the CSS fallback; Impacts never affect the flight, video, chat or gestures (Requirement 4.2).

## Testing

- **Unit:**
  - the landed signal set on completion only, for all three sources;
  - the hub: one loop for two sinks, the loop stopping on the last detach, and the fallback;
  - the envelope, burst timing and flicker bound;
  - the component lifetime, reduced motion and cleanup.
- **E2E (fake camera):** a Playground throw shows an Impact on the partner panel that ends after about 2.5 s.
- **Manual:** the fire's look, variation, no flashing, and both panels in a Match.
