# Implementation Plan

> The root cause is unconfirmed, so this plan deliberately has no bug-condition exploration property test and no fix-checking property tests. All tests are example-based Vitest tests, plus one Playwright run. No task commits.

- [x] 1. Diagnostics recorder, sanitizers and URL flag parsing
  - Create `apps/web/src/engines/rtc/diagnostics.ts` (no Svelte or UI imports) with `parseRtcDebugFlags`, the `DiagnosticsEvent` union (enums, numbers and booleans only), `DiagnosticsSink`, `createRtcDiagnostics({ now, header })` (ring buffer max 500 with a `dropped` count, candidate counters outside the buffer, relative ms timestamps, `subscribe`, `snapshot`, `toText`), `summarizeCandidate`, `errorName`, `matchRef` (6 hex digits of FNV-1a) and `browserFamily`
  - `record` re-checks allowlisted fields. No console output and no network access
  - Add `apps/web/src/engines/rtc/diagnostics.test.ts`: flag parsing (`?rtcDebug=1`, `&disableDataChannel=1`, `disableDataChannel` alone ignored, `rtcDebug=0` and `rtcDebug=true` off), ring buffer cap and `dropped`, counters kept after overflow, timestamps, `browserFamily` for Pixel 7 and desktop Chrome
  - Add the leak test: realistic SDP, IPv4, IPv6 and `.local` candidates (host, srflx, relay, tcp), ports, ufrag, TURN username and credential, token, full Match_ID, email, and error messages containing IPs, sent through every entry point. Assert `toText()` contains none of the literals and no IPv4, IPv6 or `.local` pattern
  - Run `pnpm --filter @josschat/web exec vitest run src/engines/rtc/diagnostics.test.ts`
  - _Bug_Condition: isBugCondition(input) = URLSearchParams(input.search).get('rtcDebug') = '1'_
  - _Requirements: 2.1, 2.3, 2.6, 2.7, 2.8, 3.1_

- [x] 2. Optional instrumentation hooks and DataChannel disable switch
  - `peerConnection.ts`: add the optional `PeerConnectionLike` members (`iceGatheringState`, `connectionState`, `signalingState`, their `on…change` handlers, `getStats`) and the `PeerSessionOptions.diagnostics` and `disableDataChannel` options
  - Offerer skips the `createDataChannel` block when disabled. Answerer leaves `ondatachannel` unset when disabled. Do not touch `buildRtcConfiguration`, timeouts, roles, message flow or `bindAnswererSenders`
  - With a sink only: record `peer-created`, the extra state handlers, SDP step ok or fail (error name only, then the existing `catch` handles it), local and remote candidate summaries, and a bounded `getStats` poll (≤5 polls at 1000 ms, injected timers, stopped on `close()` or when a pair is found). `close()` clears the extra handlers and the poll timer
  - `chatController.ts`: add the `diagnostics` and `disableDataChannel` options, pass them to `createPeer`, extend the `attach(null)` branch in `openPeer` with `|| options.disableDataChannel === true`, and record sent and received types, error codes, signaling status and close codes, `connect-timeout`, peer failure reasons and Chat_State kinds. Pass `onInvalidMessage` (reason only) from `defaultSignaling`. `signalingClient.ts` stays unchanged
  - `lobbySession.ts`: parse the flags once, and only when they are enabled build the recorder (header: commit from `__JOSSCHAT_COMMIT__` or `'unknown'`, `browserFamily`, Privacy_Mode, `disableDataChannel`). Pass it to the controller and expose `diagnostics?` on `LobbySession`. Add the `define` in `vite.config.ts` with a try/catch fallback and the `declare const`
  - Tests in `peerConnection.test.ts` and `chatController.test.ts`: by default, no extra handlers are assigned, `getStats` is never called and the Offerer calls `createDataChannel` once with an unchanged RTCConfiguration. With `disableDataChannel`, there is no `createDataChannel` or `onDataChannel` call, the offer is still sent, the Answerer `ondatachannel` stays unset and the interaction is unavailable for both roles. With a sink, the SDP steps, candidate counts, poll bound, role, signal types, close code and `connect-timeout` are recorded
  - Run `pnpm --filter @josschat/web exec vitest run src/engines/rtc`. Existing tests must pass unmodified
  - _Bug_Condition: dataChannelDisabled(input) = isBugCondition(input) AND disableDataChannel = '1'_
  - _Expected_Behavior: Property 1 in design (sanitized events, switch via the "unsupported" path)_
  - _Preservation: Property 2 in design (no recorder means identical behavior)_
  - _Requirements: 2.2, 2.6, 2.7, 3.1, 3.2, 3.3, 3.4, 3.6_

- [x] 3. Diagnostic panel with Copy Diagnostics
  - Create `apps/web/src/features/chat/RtcDiagnosticsPanel.svelte`: a fixed, compact corner overlay on a `<details>` element, collapsed by default, with `aria-label`, an event count in the summary, and when open the header, candidate counts, selected pair, last failure and a scrollable event list. It subscribes only while mounted and stays at event rate
  - "Copy Diagnostics" uses `navigator.clipboard.writeText(toText())` and shows the status "Copied". If the clipboard is missing or rejects, show a focused, pre-selected `readonly` textarea and the status "Clipboard unavailable. Select the text and copy it manually."
  - `HomeView.svelte`: render the panel only when `session.diagnostics` is defined. No change to the M2.5 layout otherwise
  - Extend `homeView.render.test.ts` (and `homeView.fixture.ts` if needed): no panel without diagnostics; with diagnostics, the panel is collapsed and has an accessible name; Copy calls a mocked clipboard with the text; the fallback textarea appears on a missing or rejecting clipboard
  - Run `pnpm --filter @josschat/web exec vitest run src/features/chat`
  - _Requirements: 2.4, 2.5, 3.5_

- [x] 4. Repair the M2 two-browser e2e spec and remove the probe
  - In `apps/web/e2e/m2/twoBrowserChat.spec.ts`, replace `waitForURL('**/chat')` with a wait for pathname `/`, and click "I am 18 or older" only if it becomes visible within a short timeout. Keep the `chat-state` and `chat-controls` selectors and the match, Next, Stop and Block steps
  - Delete the untracked `apps/web/e2e/m2/zzProbe.spec.ts`
  - Run once: `pnpm --filter @josschat/web exec playwright test e2e/m2/twoBrowserChat.spec.ts` and record the actual result
  - _Requirements: 2.9, 2.10_

- [x] 5. Checkpoint and two-device A/B instructions
  - Run sequentially from the repo root: `pnpm test`, then `pnpm typecheck`, then `pnpm build`. Report the real results, and do not bypass failures
  - Write `docs/rtc-diagnostics.md`:
    - Setup: `pnpm dev`, plus an HTTPS tunnel to the Vite dev server (port 5173) only, as in the README "Mobile testing over HTTPS". Never tunnel the API. Set `JOSSCHAT_DEV_ALLOWED_HOSTS` to the tunnel hostname and restart `pnpm dev`
    - URLs: desktop Chrome opens `http://localhost:5173/?rtcDebug=1` and the Pixel 7 opens `https://<tunnel-hostname>/?rtcDebug=1` for run A. Both open the same URL with `&disableDataChannel=1` added for run B. Both devices must use the same flags, sign in as two different testers, and reload after changing flags
    - Run: Start on both. The server decides which device is the Offerer, so read the role from each panel and note it. Repeat each variant at least twice, and if possible swap which device presses Start first
    - Collect: after success or "Could not connect to your partner", open the panel and press "Copy Diagnostics" (or use the textarea fallback), then paste both devices' text with the variant label into the issue or chat. The text contains no IPs, SDP or credentials, but review it before sending
    - Cleanup: stop the tunnel and clear `JOSSCHAT_DEV_ALLOWED_HOSTS`. Note that the real-device results are manual verification, kept separate from automated tests
  - Ensure all tests pass, and ask the user if questions arise
  - _Requirements: 2.1, 2.2, 2.4, 2.5, 3.1, 3.3_
