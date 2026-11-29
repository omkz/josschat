# Worker compatibility spike: decision record

Requirement 16. Records whether MediaPipe inference stays on the main thread
or moves to a Web Worker, and the real-device measurements behind that
decision. The harness and how to run it are described in
[`apps/web/src/spikes/worker-compat/README.md`](../../apps/web/src/spikes/worker-compat/README.md).

## Status

**Not run.** The spike has not been run on a real device. This record
contains no measurements (Requirement 16.4).

Results from automated or headless browsers (for example the headless
Chromium smoke run of the harness) are not device measurements and do not
belong in this record.

## Decision

**Undecided.** The Playground runs MediaPipe inference on the main thread,
which is the M1 default (Requirements 4.4, 15.6). It stays the default until
this record contains real-device measurements that justify a change.

A decision to move to a worker must name the worker kind, WASM loader and
delegate it adopts, cite the runs below that support it, and come with the
Requirement 15.6 safeguards: feature detection, a controlled fallback to
main-thread inference, a disposal and termination path, and an error path.
Until then the spike code stays out of the production bundle
(Requirement 16.5).

| Field | Value |
| --- | --- |
| Decision | Undecided (current default: main thread) |
| Adopted configuration | None |
| Supporting runs | None |
| Decided by / date | Not decided |
| Rationale | Not run |

## How to fill in this record

1. Run the harness on a real device as described in the spike README. Keep
   the tab visible for each measurement run.
2. Add one section per device under [Runs](#runs) by copying the
   [run template](#run-template). Fill in the device name by hand; the
   browser cannot report it reliably.
3. Copy values from the exported results JSON. Discard runs with
   `valid: false`. Attach or link the full JSON for every run you cite.
4. Compare the main thread with at least one working worker configuration
   that uses the same delegate on the same device (Requirement 16.2).
5. Change [Status](#status) to "Run" with the date, fill in the
   [Decision](#decision) table, and state which measurements support it
   (Requirement 16.3).

Never write a number here that did not come from a recorded real-device run.

## Runs

None recorded.

## Run template

Copy this section into [Runs](#runs) for each device and browser.

### Device: _name and model_

#### Environment

| Field | Value |
| --- | --- |
| Device (entered by hand) | |
| OS and version | |
| Browser and version | |
| `environment.userAgent` | |
| `environment.userAgentBrands` | |
| `environment.platform` | |
| `environment.mobile` | |
| `environment.hardwareConcurrency` | |
| `environment.devicePixelRatio` | |
| Power state (plugged in / battery, power saving) | |
| Page origin (localhost, port forwarding, HTTPS tunnel) | |
| `recordedAt` of the first and last run | |
| `harnessVersion` | |
| Results JSON (attachment or link) | |

#### Main-thread features

Copy the **Main-thread features** panel: each capability with `supported`
or `unsupported`.

#### Compatibility checks

One row per case from **Run compatibility checks**. Result is `ok`,
`failed` or `unsupported`; the detail column holds the error text or the
missing capability.

| Worker | WASM loader | Delegate | Result | Detail |
| --- | --- | --- | --- | --- |
| module | classic | GPU | | |
| module | classic | CPU | | |
| module | module | GPU | | |
| module | module | CPU | | |
| classic | classic | GPU | | |
| classic | classic | CPU | | |
| classic | module | GPU | | |
| classic | module | CPU | | |

#### Measurements

One column per valid run. Use the same delegate for the main-thread run and
the worker runs it is compared with. `roundTripMs` and `load.libraryLoadMs`
are worker-only and stay `null` for the main thread.

| Field | Main thread | Worker | Worker |
| --- | --- | --- | --- |
| `config.mode` | main-thread | worker | worker |
| `config.workerKind` | n/a | | |
| `config.wasmLoader` | n/a | | |
| `config.delegate` | | | |
| `valid` | | | |
| `requestedDurationMs` | | | |
| `measuredDurationMs` | | | |
| `videoSize` | | | |
| `load.libraryLoadMs` | null | | |
| `load.landmarkerCreateMs` | | | |
| `inferenceMs` mean / p50 / p95 | | | |
| `inferenceMs` min / max / n | | | |
| `roundTripMs` mean / p50 / p95 | null | | |
| `roundTripMs` min / max / n | null | | |
| `mainThreadBlockingMs` mean / p50 / p95 | | | |
| `mainThreadBlockingMs` min / max / n | | | |
| `frameIntervalMs` mean / p50 / p95 | | | |
| `frameIntervalMs` min / max / n | | | |
| `renderFps` | | | |
| `inferencesPerSecond` | | | |
| `errors` | | | |

`renderFps` comes from a 2D-canvas `requestAnimationFrame` loop. It is a
proxy for main-thread render headroom, not the Playground's WebGL renderer
(see the spike README).

#### Observations

Anything the numbers do not show: thermal throttling, visible stutter,
tracking quality differences, errors during setup.
