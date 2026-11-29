# Worker compatibility spike (Requirement 16)

Dev-only harness that checks whether MediaPipe hand inference can run in a Web
Worker and measures it against the main thread. The Playground keeps running
inference on the main thread (Requirement 4.4, 15.6) unless a recorded
decision adopts a worker.

The harness records only what the browser reports during a run. It writes no
numbers into any document. Copy the results JSON into the spike decision
record, [`docs/spikes/worker-compat.md`](../../../../../docs/spikes/worker-compat.md),
by hand, together with the device name, which the browser cannot report
reliably. The record currently states "not run" and holds no measurements.

## Run it

```sh
pnpm setup:models   # once, places the self-hosted WASM and .task files
pnpm dev
```

Open `http://localhost:5173/spikes/worker-compat.html`. On Android, the
camera needs HTTPS outside localhost: reach the web dev server through an
HTTPS tunnel only (never expose other endpoints) or use Chrome remote
debugging port forwarding so the phone loads `localhost:5173`.

1. Check **Main-thread features**. Anything shown as `unsupported` is not
   attempted.
2. **Run compatibility checks** runs 8 cases: module or classic worker, classic
   or module WASM loader, GPU or CPU delegate. Each case starts a fresh
   worker, loads the library and the hand model, runs one inference on a blank
   64x64 bitmap to confirm the delegate executes, and terminates the worker.
   A case shows `ok`, `failed` with the error text, or `unsupported` with the
   missing capability (for example, no WebGL2 on OffscreenCanvas for GPU).
3. **Start camera**, choose a mode, loader and delegate, then **Run
   measurement**. Keep the tab visible: a hidden tab marks the run invalid.
   Run the main thread and at least one working worker configuration with the
   same delegate on the same device.
4. **Copy results JSON** and attach it to the
   [decision record](../../../../../docs/spikes/worker-compat.md).

## What a measurement contains

- `inferenceMs`: time inside `detectForVideo` (on the main thread, or inside
  the worker).
- `roundTripMs` (worker only): `createImageBitmap`, transfer, inference and
  the reply.
- `mainThreadBlockingMs`: main-thread time per inference call. For the main
  thread this equals inference; for a worker it is `createImageBitmap` plus
  `postMessage`.
- `frameIntervalMs` and `renderFps`: intervals between `requestAnimationFrame`
  callbacks of a loop that draws the camera frame to a 2D canvas. This is a
  proxy for main-thread render headroom, not the Playground's WebGL renderer.
- `inferencesPerSecond`: completed inferences divided by the measured
  duration. Inference is attempted on every animation frame with at most one
  frame in flight, the same rule for both modes.
- `valid: false` with `invalidReason` when the tab was hidden, the run was
  cancelled, an error occurred or no samples were recorded. Do not use
  invalid runs.

Statistics are mean, nearest-rank p50 and p95, min and max, and `n`. A metric
with no samples is `null`.

## Loader variants

- Classic worker: `importScripts` loads the tasks-vision IIFE bundle (global
  `Vision`). MediaPipe loads the WASM loader with `importScripts`. The Vite
  dev server injects an ES `import` into `.js` files it serves, so the harness
  passes the untouched IIFE text as a same-origin blob URL instead. A
  production classic worker would need its own build step for the bundle.
- The worker's `importScripts` feature is probed by calling it with no URLs:
  module workers define the function but throw.
- Module worker: `import()` loads the tasks-vision ES module. `importScripts`
  throws in module workers, so MediaPipe falls back to `import()` of the WASM
  loader. The classic loader (`vision_wasm_internal.js`) does not set a
  global `ModuleFactory` when imported as a module, so the module worker with
  the classic loader is expected to fail with "ModuleFactory not set". The
  module loader (`vision_wasm_module_internal.js`) is the variant meant for
  this case.
- The classic loader comes from the self-hosted `/models/wasm/`. The module
  loader is served same-origin by the Vite dev server from the installed
  package, because `public/models/` holds only the classic variant. If a
  decision adopts a module worker, add the module variant to
  `pnpm setup:models` so it is self-hosted like the rest.

## Isolation from production

- The entry is `apps/web/spikes/worker-compat.html`, which is not a Vite build
  input. `pnpm build` uses only `index.html`, so no spike code or spike asset
  URL reaches `dist/`.
- `src/spikes/noProductionImports.test.ts` fails if any file outside
  `src/spikes/` references it, or if `index.html` or `vite.config.ts` names it.
- Spike code may import production modules (tracking constants, the
  MediaPipe wrapper); the reverse is not allowed.

## Disposal

Each worker client removes its listeners and calls `terminate()` on dispose,
after waiting at most 2 s for the worker to close its landmarker. A
measurement releases its landmarker or worker, its animation frame and its
visibility listener before it reports. Leaving the page cancels the run and
stops the camera tracks.
