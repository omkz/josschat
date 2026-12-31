# Benchmark_Runner (M4.3, dev only)

Records one Benchmark_Scenario and downloads one JSON result. Loaded only by
`pnpm dev`; production builds do not contain it (`src/dev/noProductionImports.test.ts`,
`e2e/perf/devBoundary.spec.ts`).

## Run on the Reference_Device (Device_Run)

1. `pnpm dev`, open `http://localhost:5173` in Chrome, plugged in, nothing
   else heavy running. Keep the tab visible for the whole run.
2. Set the scenario up through the normal UI and start the camera:

   | `scenario` | Setup |
   | --- | --- |
   | `camera-only` | Home: Settings → Gesture tracking off (or an effect of None) |
   | `hand` | Home in Gesture_Mode with Ghost neutral, or Playground → Spell |
   | `face-hand` | Playground → Ghost (or Home with Ghost transformed) |
   | `active-effects` | Perform the Fireball combo, Shield (Spell) and Ghost during the run |
   | `match` | A connected Match with an active effect (tester accounts) |

3. In DevTools → Console:

   ```js
   await __josschatBench.run({ scenario: "hand", runType: "device", label: "baseline" })
   ```

   Options: `stability: "still" | "motion"` (hand held still, or moved fast
   side to side), `warmupMs` (default 10000), `measureMs` (default 30000;
   600000 for the Sustained_Run), `download: false`.
4. Check `valid` and `invalidReasons` in the downloaded file. Repeat invalid
   runs. Enter device name, CPU, power state and display refresh rate by hand
   in the report; the browser cannot report them.

`__josschatBench.snapshot()` returns the live diagnostics; `resources()` the
WebGL counts. For heap numbers, press "Collect garbage" in DevTools →
Memory before a run; `performance.memory` is approximate.

The result holds numbers, enum names, timestamps, the user agent and the
commit only. Landmarks feed in-memory stability sums and are never stored.
