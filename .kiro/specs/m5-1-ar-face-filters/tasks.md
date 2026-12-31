# Implementation Plan: M5.1 AR Face Filters

## Overview

Work happens on `staging`; `main` is never modified. Paths are under `apps/web/src`. Each task runs its own and the touched modules' tests (`pnpm --filter @josschat/web exec vitest run <files>`). Full suites run in task 6. No dependency, backend or database change.

## Tasks

- [x] 1. Filter registry and typed switcher
  - Add `features/playground/faceFilters.ts`: `FaceFilterId = "off" | "sunglasses"`, frozen definitions `{ id, label, description }`, and the default `"off"`.
  - Give `createEffectVisualSwitcher` a key type parameter (`ActiveEffectId` by default). Existing callers and tests stay unchanged.
  - Add the filter guard: it wraps a filter visual, catches throws from `init`, `update` and `recreate`, disposes and unregisters the visual, and calls `onFilterError`.
  - Tests: registry ids are unique and include `"off"`; the switcher works with the new key type; a throwing guarded visual is removed, reported once and does not throw into the engine.
  - _Requirements: 1, 5.2, 6_

- [x] 2. Head pose
  - Add `engines/render/effects/sunglassesPose.ts`, which writes the pose into a reused `Matrix4`. It uses Ghost's scene convention `(x·W, (1 − y)·H, −z·W)` and these landmarks:
    - origin: the midpoint of the outer eye corners (33, 263);
    - X axis: from one corner to the other;
    - Y axis: forehead (10) minus chin (152), made orthogonal to X;
    - Z axis: their cross product;
    - scale: the eye-corner distance.
  - Tests on synthetic landmarks: identity pose; roll, yaw and pitch of known angles; scale with face size; no allocation per call.
  - _Requirements: 2.1, 2.2_

- [x] 3. Sunglasses visual with occlusion
  - Add `engines/render/effects/sunglassesVisual.ts`:
    - **Glasses:** procedural geometry built once in `init` (lenses, bridge, temple arms), black frames, dark glossy lenses (`MeshPhongMaterial`), and the visual's own ambient and directional light.
    - **Occluder:** a depth-only mesh drawn first. It combines the `buildFaceTopology` face surface with a skirt from the face-oval ring to a copy pushed back by about 0.6 × face width (provisional). The glasses use `depthTest: true`.
    - **Visibility:** drawn only with a tracked face, the filter active, Ghost not transformed and the topology loaded. On reacquisition the new pose applies directly. No animation.
    - **Lifecycle:** `recreate` and an idempotent `dispose` release geometries, materials and lights.
  - Tests: the visibility rules; the occluder writes depth only and renders before the glasses; no per-tick allocation; `getStats` counts return to the baseline after `dispose`.
  - _Requirements: 2, 5.1, 6.2, 7_

- [x] 4. Orchestrator and browser session
  - Orchestrator:
    - `faceFilter` state, `setFaceFilter(id)`, `snapshot.faceFilter` and `RenderInput.faceFilter`;
    - add `"face"` to `loadedModelList()` and `inferenceModelList()` while a filter is active (face only with gesture tracking off);
    - load and release models like `setActiveEffect`;
    - `stop()` activates `"off"` on the filter switcher; `start()` restores the selected filter.
  - `browserSession.ts`: create the second switcher (`off: []`, `sunglasses: [guarded createSunglassesVisual]`) with `onFilterError`, kept separate from `onVisualsError`.
  - Tests:
    - model lists for every combination of filter, effect and tracking switch, and for Gesture_Mode with Ghost neutral or transformed;
    - filter off leaves today's model lists unchanged;
    - camera stop releases the filter visuals and restart restores them;
    - `setFaceFilter` never calls camera, render lifecycle or chat methods;
    - a filter error leaves the phase `running`.
  - _Requirements: 3.2, 4, 5.2, 6, 8_

- [x] 5. Pickers
  - **Playground:** a "Face filter" radio group next to the effect picker.
  - **Home:** a "Face filter" group in Settings, with the selection held in `lobbySession` for the page session.
  - Both show a loading state while the face model loads, and the filter error with retry. Accessible labels and keyboard use. Guests included.
  - Tests: render and a11y tests for both pickers; the loading and error states.
  - _Requirements: 3, 4.3, 5.2_

- [x] 6. Verification
  - E2E (fake camera, model assets blocked where needed): the Playground picker lists Off and Sunglasses, and its loading and error states work while the camera stays Active.
  - E2E (M2 two-browser, mock media): switching filters during a connected Match keeps the partner receiving frames (`remoteFrameWatch`), with no renegotiation.
  - Run `test`, `typecheck`, `build`, `test:e2e` and `test:perf`.
  - Write `docs/m5-1-manual-verification.md` (manual checks pending), covering:
    - alignment while turning, tilting and nodding;
    - the far temple arm hiding behind the head;
    - reacquisition after leaving the frame;
    - Ghost interplay;
    - the partner's view;
    - releasing and restoring the filter on camera stop and restart.
  - _Requirements: 2–8_
