# RTC connection diagnostics: two-device A/B run

This guide collects WebRTC connection diagnostics from desktop Chrome and a Pixel 7 (Android Chrome) for the bugfix spec `.kiro/specs/rtc-connection-diagnostics`. The root cause of "Could not connect to your partner" between these two devices is not confirmed yet. Two variants are compared:

- **Run A**: diagnostics on, normal behavior (`?rtcDebug=1`).
- **Run B**: diagnostics on, DataChannel disabled on both sides (`?rtcDebug=1&disableDataChannel=1`). The video call still connects, but the cross-screen interaction is unavailable on both sides.

Diagnostics are off unless the page is loaded with exactly `rtcDebug=1`. `disableDataChannel=1` has no effect without `rtcDebug=1`. Real-device results from this guide are manual verification. Record them here and keep them separate from the automated test results.

## Setup

1. Start the app from the repository root:
   ```sh
   pnpm dev
   ```
2. Start an HTTPS tunnel to the **Vite web dev server on port 5173 only**, as described in the README section "Mobile testing over HTTPS". Never tunnel the API port (8787) or any other port. The phone reaches the API only through the Dev_Proxy paths `/api` and `/ws` on the tunnel hostname. Example tunnel commands (not project dependencies): `cloudflared tunnel --url http://localhost:5173` or `ngrok http 5173`. Note the public hostname it assigns, for example `abc123.example-tunnel.dev`.
3. Stop `pnpm dev` and start it again with the tunnel hostname allowed:
   ```sh
   JOSSCHAT_DEV_ALLOWED_HOSTS=abc123.example-tunnel.dev pnpm dev
   ```
   You can also set `JOSSCHAT_DEV_ALLOWED_HOSTS` in the root `.env`. The value is an exact hostname, without scheme, port or wildcard. Restart `pnpm dev` after every change to it.

### Which origin each device uses

Recommended: **desktop Chrome on `http://localhost:5173`, Pixel 7 on `https://<tunnel-hostname>`**. This is the setup already used by `docs/m2-manual-verification.md`, and it works with the current configuration:

- In development the API adds `https://<host>` for each `JOSSCHAT_DEV_ALLOWED_HOSTS` entry to the allowed origins (`apps/api/src/middleware/origin.ts`, `resolveAllowedOrigins`). The same list is passed to Better Auth as `trustedOrigins`. So `http://localhost:5173` (from `JOSSCHAT_ALLOWED_ORIGINS`) and the tunnel origin are both accepted for sign-in and for the `/ws` upgrade. `JOSSCHAT_ALLOWED_ORIGINS` needs no change.
- Session cookies are host-only, so each device simply has its own cookie for the origin it uses. In development cookies are not marked `Secure` (`useSecureCookies` is off only in development), so they work on `http://localhost` and on the HTTPS tunnel.
- Both origins are secure contexts, so the camera and the clipboard API work on both.

Opening the tunnel URL on the desktop too also works, but it routes the desktop's signaling through the tunnel and adds a dependency without benefit. Do not switch one browser between the two origins during a run: each origin needs its own sign-in.

## URLs

Sign in first, then open the diagnostics URL. Signing in at `/login` redirects to `/` without query flags, so the flag must be added afterwards.

| Variant | Desktop Chrome | Pixel 7 |
| --- | --- | --- |
| A | `http://localhost:5173/?rtcDebug=1` | `https://<tunnel-hostname>/?rtcDebug=1` |
| B | `http://localhost:5173/?rtcDebug=1&disableDataChannel=1` | `https://<tunnel-hostname>/?rtcDebug=1&disableDataChannel=1` |

Rules:

- Sign in as two different testers: tester A on the desktop at `http://localhost:5173/login`, tester B on the Pixel at `https://<tunnel-hostname>/login`.
- Both devices must use the same variant at the same time.
- The flags are read once per page load. Reload both pages after changing flags.
- Check the panel header before each attempt: "DataChannel" must read `enabled` for run A and `disabled` for run B on both devices.
- Reload both pages before each attempt. Each page load starts a fresh event log, so every copied text covers exactly one attempt.

## Run

1. Open the "RTC diagnostics" panel in the top-left corner of the video stage on both devices. It is collapsed by default.
2. Press Start on both devices. Note which device pressed Start first.
3. The server decides which device is the Offerer. Read the role from each panel: the event `peer-created role=offerer` or `peer-created role=answerer`. Note the desktop role in the results table.
4. Wait until the call connects or the app shows "Could not connect to your partner".
5. Collect the diagnostics (next section), then reload both pages for the next attempt.
6. Repeat each variant at least twice. If possible, swap which device presses Start first between attempts.

Gesture tracking:

- The Pixel starts with gesture tracking off by default (coarse primary pointer). Leave it off.
- Leave the desktop at its default (gesture tracking on) for the first pass.
- Optional extra run: turn desktop gesture tracking off (Settings, then "Gesture tracking") and repeat run A. This rules out main-thread load on the desktop as a factor; the Playwright run for this spec showed headless pages starved by tracking. Note "desktop tracking off" in the results table.

## Collect

1. After success or "Could not connect to your partner", open the panel and press "Copy Diagnostics". The status reads "Copied".
2. If the status reads "Clipboard unavailable. Select the text and copy it manually.", a pre-selected text field appears. Copy its text by hand. The clipboard API needs a secure origin; `http://localhost` and the HTTPS tunnel both are one, so the fallback should be rare.
3. Paste both devices' text into the issue or chat with a label, for example:
   ```text
   Variant A, attempt 1, desktop pressed Start first, desktop = Offerer
   --- desktop
   <pasted text>
   --- Pixel 7
   <pasted text>
   ```
4. Review the text before sending. It contains enumerated states, counters, candidate types, error names and a short match reference. It contains no IP addresses, ports, SDP, ICE credentials, tokens, emails or full match IDs.

## Results

Fill in one row per attempt. Outcome is "connected" or "Could not connect to your partner" (plus the "Last failure" value from the panel, if any).

| Variant | Attempt | Started first | Desktop role | Outcome desktop | Outcome Pixel | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| A | 1 | pending | pending | pending | pending | |
| A | 2 | pending | pending | pending | pending | |
| B | 1 | pending | pending | pending | pending | |
| B | 2 | pending | pending | pending | pending | |
| A (desktop tracking off, optional) | 1 | pending | pending | pending | pending | |

Also record the desktop Chrome version, the Pixel's Android and Chrome versions (`chrome://version`), and the network setup, for example "desktop and Pixel on the same Wi-Fi".

## Cleanup

1. Stop the tunnel. Anyone who knows the address can open the page while it runs.
2. Clear `JOSSCHAT_DEV_ALLOWED_HOSTS` (unset it, or empty it in `.env`) and restart `pnpm dev`, so the dev server accepts localhost only again.
3. Open the app without `?rtcDebug=1` for normal use. Without the flag no recorder is created and nothing is recorded.
