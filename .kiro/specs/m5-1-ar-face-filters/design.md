# Design Document

## Overview

A face filter is a second set of Effect visuals, selected independently of the Active_Effect, reading the existing `RenderInput.face` landmarks. No new tracking instance, render loop, canvas or network path.

```text
Filter_Picker ─► orchestrator.setFaceFilter(id)
  ├─ model lists: + "face" while a filter is active (never "hand")
  └─ filterVisuals.activate(id)   (second EffectVisualSwitcher)
Tick: face landmarks ─► RenderInput.face ─► SunglassesVisual ─► Composite_Canvas ─► captureStream
```

## Components

### Registry (`features/playground/faceFilters.ts`)

Like `effects.ts`: a frozen record of `{ id, label, description }` keyed by `FaceFilterId = "off" | "sunglasses"`, defaulting to `"off"`. A new filter adds one entry and one visual factory (Requirement 1).

### Visual switching

`createEffectVisualSwitcher` gets a type parameter for its key. `browserSession.ts` creates a second instance keyed by `FaceFilterId` (`off: []`, `sunglasses: [createSunglassesVisual]`). Switching disposes the previous filter's GPU objects (Requirement 6.2).

### Orchestrator

- **State:** `faceFilter`, `setFaceFilter(id)` and `snapshot.faceFilter`. `setFaceFilter` activates the filter visuals and loads or releases models like `setActiveEffect`. It never touches the camera, the Render_Engine lifecycle or the chat controller (Requirement 8).
- **Camera stop and restart:** `stop()` keeps the Render_Engine initialized and its resources, so it explicitly activates `"off"` on the filter switcher and releases the filter GPU objects. `start()` activates the selected `faceFilter` again (Requirement 6.2).
- **Model lists:** `loadedModelList()` and `inferenceModelList()` add `"face"` while a filter is active. With gesture tracking off they return `["face"]` only (Decision 3). With the filter off they are unchanged (Requirement 4.2).
- **Render input:** `RenderInput.faceFilter` is set each tick.
- **Loading and failure:** the existing `models` snapshot state and `retryTracking` cover the loading state and a load failure (Requirements 4.3, 5.2).

### Sunglasses visual (`engines/render/effects/`)

- **Coordinates:** pose and occluder use Ghost's scene convention, `(x·W, (1 − y)·H, −z·W)`, with W and H the composite size.
- **`sunglassesPose.ts`** (pure): Head_Pose in those scene units.
  - Origin: the midpoint of the outer eye corners (33, 263).
  - X axis: from one corner to the other.
  - Y axis: forehead (10) minus chin (152), made orthogonal to X.
  - Z axis: their cross product.
  - Scale: the eye-corner distance.

  It writes into a reused `Matrix4`.
- **`sunglassesVisual.ts`:**
  - **Model:** procedural geometry built once in `init`: two rounded lenses, a bridge and two temple arms. Black frames, dark glossy lenses (`MeshPhongMaterial`), with the visual's own ambient and directional light. No model file or loader.
  - **Visibility:** drawn only with a tracked face, Sunglasses active and Ghost not transformed (Decision 2). On reacquisition the new pose applies directly, without interpolation (Requirement 5.1).
- **Occluder** (Requirement 7): a depth-only mesh drawn first (`colorWrite: false`, `depthWrite: true`). It combines:
  - the face surface, using the `buildFaceTopology` triangles from `ghostTopology.ts`;
  - a skirt from the face-oval ring to a copy pushed back by about 0.6 × face width (provisional), standing in for the sides of the head.

  The glasses use `depthTest: true`, so the far temple arm hides behind the head while the near arm stays visible. Topology loads through `loadFaceTopologySource`, the chunk tracking already uses. The glasses stay hidden until it is ready.
- **Lifecycle:** no per-tick allocation. `dispose` releases geometries, materials and lights.

### Failure isolation (Requirement 5.2, 6)

The filter switcher wraps each filter visual in a guard. A throw from `init`, `update` or `recreate` is caught. The guard then:
- disposes and unregisters the visual;
- calls a separate `onFilterError`, which sets a filter error state with retry (re-selecting the filter).

It never calls `onVisualsError` or the renderer error state. The tick, the camera, the Match and the other effects keep running. A topology import failure takes the same path.

### Pickers

- **Home:** a "Face filter" radio group in Settings (Decision 4), held in `lobbySession` for the page session.
- **Playground:** a radio group next to the effect picker.

Both show a loading state or the tracking error with retry, for guests too (Decision 5).

## Mirroring and quality

Visuals draw unmirrored, so the preview's CSS mirror covers the glasses (Requirement 2.2). Scene units are composite pixels, so Render_Scale cannot misalign them.

## Error handling

- **Face loss:** the glasses and the occluder hide.
- **Load failure:** the existing tracking error with retry. Effects and the Match keep running.
- **Filter visual failure:** isolated by the guard (see Failure isolation).

## Testing

- **Unit:**
  - pose math on synthetic landmarks (roll, yaw, pitch, scale);
  - visibility rules (no face, Ghost transformed, filter off, topology not ready);
  - orchestrator model lists for the filter, effect and tracking-switch combinations;
  - the typed switcher and the guard (a throwing filter visual never reaches the render error path);
  - GPU resource release on filter change, camera stop and dispose, and restoration on restart.
- **E2E (fake camera):**
  - the Playground picker, with its loading and error states while model assets are blocked;
  - M2 two-browser: switching filters during a connected Match keeps the partner receiving frames (`remoteFrameWatch`).
- **Manual (`docs/m5-1-manual-verification.md`):**
  - alignment while turning, tilting and nodding;
  - the far arm hiding;
  - reacquisition after leaving the frame;
  - Ghost interplay;
  - the partner's view.

The fake camera shows no face, so alignment and occlusion are manual checks.
