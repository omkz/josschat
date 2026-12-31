# Requirements Document

## Introduction

M7.1 adds a Fireball impact on the target video, reusing the flight overlay, palette and flight events. No new models, network messages, backend or dependencies.

**Decisions (approved):**
1. **Trigger:** each side starts the Impact when its own flight completes; no new message.
2. **Rendering:** a DOM overlay like the flight, never drawn into the Composite_Canvas or transmitted.
3. **Completion only:** a flight cleared early (Match end, Next, Paused_State) shows no Impact.

## Glossary

- **Impact**: the Impact_Burst and the Impact_Flames, starting together; 2.5 s in total.
- **Impact_Burst**: a fiery burst at the arrival point, at most 400 ms.
- **Impact_Flames**: flames rising from the bottom 25–30% of the target panel for 2 s, then fading out over 500 ms.

## Requirements

### Requirement 1: Impact

1. WHEN a flight completes, THE Web_App SHALL show the Impact on the target panel: remote for outgoing, local for incoming.
2. The Impact SHALL use the Fireball palette and stay within the target panel.
3. The Impact SHALL run on its own timer, independent of the flight, and end after 2.5 s.
4. A new Impact on the same panel SHALL replace the running one. Both panels MAY show independent Impacts at once.
5. A cancelled flight SHALL never trigger an Impact.
6. Flames SHALL vary naturally in height, shape, movement and embers, with no repetitive flashing.

### Requirement 2: Contexts

1. The Impact SHALL work in the Playground (local throw) and in a connected Match (both directions).
2. Gesture and Throw_Button releases SHALL behave identically.

### Requirement 3: Reduced motion

1. With Reduced_Motion, a static glow at the panel bottom SHALL replace the burst and rising flames, fading out within 1 s.

### Requirement 4: Cleanup and preservation

1. WHEN the Match ends, on Next, on camera stop or on view disposal, every Impact SHALL be removed with its timers.
2. Flight, chat, video, gestures and moderation SHALL behave as before.
3. No Shield, damage, scoring or health.
