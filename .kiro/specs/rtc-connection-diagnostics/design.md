# RTC Connection Diagnostics Bugfix Design

## Overview

Desktop Chrome and a Pixel 7 on the same Wi-Fi fail to connect on `main` (aa85803). Loopback A/B runs could not reproduce the failure, so the root cause is unknown. This change does not fix connection behavior. It adds:

1. An opt-in, framework-free diagnostics recorder in `apps/web/src/engines/rtc/` that keeps only sanitized, enumerated values in a bounded ring buffer.
2. Optional instrumentation hooks in `peerConnection.ts` and `chatController.ts`, inactive unless a recorder is injected.
3. A DataChannel A/B switch that reuses the existing "unsupported" path.
4. A collapsible on-screen panel with "Copy Diagnostics" in `features/chat`.
5. A repaired M2 two-browser e2e spec, and removal of the temporary probe.

All of this activates only with `?rtcDebug=1`. Without the flag, `lobbySession.ts` injects nothing, and the RTC code runs exactly as before.

**No exploration or fix-checking property tests.** The root cause is unconfirmed, so no bug condition about connection success can be written as a property that holds after this change. Validation uses example-based Vitest tests (default behavior unchanged, switch works, no sensitive data leaks) and one Playwright run of the repaired spec.

## Glossary

- **Bug_Condition (C)**: Diagnostics are requested for this page load, meaning the URL has `rtcDebug=1`. The connection failure itself cannot be expressed as a condition yet.
- **Property (P)**: When C holds, sanitized diagnostics are recorded and shown, and the DataChannel is disabled only when `disableDataChannel=1` is also present.
- **Preservation**: When C does not hold, behavior is identical to the current code: no recorder, no extra handlers, no `getStats`, no panel, and the same negotiation.
- **RtcDiagnostics**: The recorder created by `createRtcDiagnostics()` in `engines/rtc/diagnostics.ts`.
- **DiagnosticsSink**: The narrow `record(event)` interface the engines receive. It is optional and `undefined` by default.
- **createPeerSession**: `engines/rtc/peerConnection.ts`. It owns one `RTCPeerConnection`, and the Offerer creates the `josschat-interaction` channel there.
- **openPeer**: In `engines/rtc/chatController.ts`. It builds the peer session and calls `matchInteraction.attach(null)` when no channel exists. This is the existing "unsupported" path.
- **createLobbySession**: `features/chat/lobbySession.ts`. It is the only place that reads the URL flags and builds the recorder.

## Bug Details

### Bug Condition

The observable bug is a failed connection between real devices, and its cause is unknown. Today, connection details are invisible on the Pixel 7, and an A/B comparison needs script injection. The condition this change acts on is the diagnostics request.

**Formal Specification:**
```
FUNCTION isBugCondition(input)
  INPUT: input of type { search: string }   // location.search of the page load
  OUTPUT: boolean

  params := URLSearchParams(input.search)
  RETURN params.get('rtcDebug') = '1'
END FUNCTION

FUNCTION dataChannelDisabled(input)
  RETURN isBugCondition(input) AND URLSearchParams(input.search).get('disableDataChannel') = '1'
END FUNCTION
```

### Examples

- `https://<tunnel>/` on the Pixel 7 fails with "Could not connect to your partner", and nothing explains the failure. Expected with `?rtcDebug=1`: the panel shows role, state transitions, candidate counts by type, the selected pair (or none) and the failure reason `connect-timeout` or `ice-failed`.
- `/?rtcDebug=1&disableDataChannel=1` as Offerer: expected result is no `createDataChannel` call, interaction "unavailable", and the offer is still sent.
- `/?disableDataChannel=1` (no `rtcDebug`): the flag is ignored and the channel is created as today.
- `/?rtcDebug=true` or `rtcDebug=0`: diagnostics stay off. Only the exact value `1` enables them.
- `twoBrowserChat.spec.ts` times out on `waitForURL('**/chat')`. Expected: it waits for `/`, clicks attestation if shown, then sees `chat-state` "Ready".

## Expected Behavior

### Preservation Requirements

**Unchanged Behaviors:**
- `buildRtcConfiguration` output: ICE servers, `iceTransportPolicy`, no `bundlePolicy` override.
- `CONNECT_TIMEOUT_MS` and `ICE_RESTART_GRACE_MS`, fixed roles, offer/answer/ICE message flow, ICE buffering through `SignalRouter`.
- Offerer transceivers plus channel creation before the first offer, and `bindAnswererSenders` on the Answerer.
- Home_View M2.5 layout, controls, notices, fireball interaction and moderation.
- No SDP, candidates or media in logs. `onEffectError` stays limited to the effect type.

**Scope:**
All page loads without `rtcDebug=1` are unaffected. This covers:
- Guest_Mode (it never builds a controller, so it never gets a recorder)
- Tester_Mode with any other or no query string
- All unit tests that build peers and controllers without the new options

## Hypothesized Root Cause

These hypotheses are unconfirmed. The diagnostics are designed to tell them apart on real devices.

1. **Extra SCTP/application transport affects ICE on the Pixel 7**: with the balanced bundle policy, the channel adds a third m-line and more candidates (4 → 6). A/B with `disableDataChannel=1` confirms or refutes this.
2. **No usable candidate pair on this Wi-Fi**: for example, the router has client isolation, or mDNS host candidates do not resolve between the devices, and with no TURN there is no relay fallback. Candidate counts by type plus the selected pair (or "none") make this visible.
3. **Negotiation step fails on one device**: an SDP step rejects, which leads to `negotiation-error`. The step and error name recording shows this.
4. **Signaling-level failure**: the socket closes, rate limiting hits, or a server `error` arrives during ICE exchange. Message type counts, error codes and close codes show this.

## Correctness Properties

Property 1: Bug Condition - Diagnostics enabled only by `rtcDebug=1` and always sanitized

_For any_ page load where `isBugCondition` holds, the system SHALL record the events listed in Requirement 2.6 with relative timestamps into a ring buffer of at most 500 events. The serialized output SHALL contain no raw SDP, candidate strings, IP addresses, mDNS names, ports, ufrag, credentials, tokens, emails or full Match_IDs. The DataChannel SHALL be disabled through the "unsupported" path exactly when `dataChannelDisabled` holds. Verified by example-based tests only (no property-based test, see Overview).

**Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8**

Property 2: Preservation - Default behavior unchanged

_For any_ page load where `isBugCondition` does not hold, the system SHALL behave exactly as the current code: no recorder, no added RTCPeerConnection handlers, no `getStats` calls, no panel, the same RTCConfiguration, timeouts and negotiation, and the Interaction_Channel created by the Offerer as today. The repaired e2e spec SHALL keep its match, Next, Stop and Block coverage.

**Validates: Requirements 2.9, 2.10, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6**

## Fix Implementation

### Changes Required

**File**: `apps/web/src/engines/rtc/diagnostics.ts` (new, no Svelte imports)

- `parseRtcDebugFlags(search: string): { enabled: boolean; disableDataChannel: boolean }`. Only the exact value `'1'` counts, and `disableDataChannel` is `enabled && param === '1'`.
- `DiagnosticsEvent`: a discriminated union whose fields are enums, numbers and booleans only. Examples: `{ kind: 'peer-created', role, gen, matchRef }`, `{ kind: 'sdp', step, ok, errorName? }`, `{ kind: 'state', machine: 'iceGathering'|'iceConnection'|'connection'|'signaling', value }`, `{ kind: 'candidate', side: 'local'|'remote', type, protocol }`, `{ kind: 'selected-pair', localType, remoteType, protocol } | { kind: 'selected-pair', none: true }`, `{ kind: 'signal', dir: 'sent'|'received', type, code? }`, `{ kind: 'failure', reason }`, `{ kind: 'socket', status, closeCode? }`, `{ kind: 'chat-state', value }`.
- Sanitizers. `summarizeCandidate(candidateString)` tokenizes the string, keeps only the protocol token and the value after `typ`, and maps both through allowlists (`host|srflx|prflx|relay`, `udp|tcp`, otherwise `'unknown'`). `errorName(e)` returns `e.name` only when it matches `^[A-Za-z]{1,40}$`, otherwise `'Error'`. `matchRef(matchId)` returns the first 6 hex digits of the FNV-1a 32-bit hash. Allowlisted enum fields are checked again in `record` before storing, so a wrong caller cannot store free text.
- `createRtcDiagnostics({ now, header })`: `record`, `subscribe`, `snapshot()` and `toText()`. It keeps a ring buffer (max 500) with a `dropped` count. Candidate counters by side, type and protocol are kept outside the buffer, so they survive overflow. Timestamps are `Math.round(now() - startedAt)`. There is no console output and no network access.
- `browserFamily(userAgent)`: returns, for example, `"Chrome Android 13x"` or `"Chrome Desktop 13x"`. It keeps the major version with the last digit replaced by `x`, and returns `"Other"` for anything else. The full UA is never stored.

**File**: `apps/web/src/engines/rtc/peerConnection.ts`

- `PeerConnectionLike` gets optional members: `iceGatheringState`, `connectionState`, `signalingState`, `onicegatheringstatechange`, `onconnectionstatechange`, `onsignalingstatechange`, and `getStats()`. Existing test doubles stay valid.
- `PeerSessionOptions` gets `diagnostics?: DiagnosticsSink` and `disableDataChannel?: boolean`.
- Offerer: when `disableDataChannel` is true, skip the `createDataChannel` block. The rest is untouched. Answerer: when it is true, do not assign `ondatachannel`.
- When `diagnostics` is defined: record `peer-created`, assign the three extra state handlers, record SDP step ok/fail around the existing awaits (failure records `errorName` and rethrows into the existing `catch`), and count local candidates in `onicecandidate` and remote ones in `applyCandidate` through `summarizeCandidate`. On the first `connected` or `failed` state, start a bounded `getStats` poll through the injected `timers`: at most 5 polls, 1000 ms apart, stopped by `close()` or by the first selected pair found. The poll uses `transport.selectedCandidatePairId`, or else the `succeeded` and `nominated` candidate pair, and reads only `candidateType` and `protocol`. `close()` also clears the extra handlers and the poll timer.
- When `diagnostics` is undefined, none of the above runs: no handlers, no `getStats`, no timers.

**File**: `apps/web/src/engines/rtc/chatController.ts`

- `ChatControllerOptions` gets `diagnostics?: DiagnosticsSink` and `disableDataChannel?: boolean`. Both are passed into `createPeer`.
- `openPeer`: extend the existing branch to `spec.role === 'offerer' || !dataChannelSupported() || options.disableDataChannel === true` so that `matchInteraction.attach(null)` reports unavailable on both roles.
- When `diagnostics` is defined, record the following through small guarded calls: sent message types in the `send` effect and in the peer `send`, received server message types (plus `code` for `error`), `signaling` status (with `code` for `reconnecting`, and the terminal reason), the `connect-timeout` timer firing, peer `failed` reasons, and Chat_State kind changes in `dispatch`.
- `signalingClient.ts` needs no change. Close codes already arrive through `SignalingStatus.reconnecting.code`, and `defaultSignaling` passes `onInvalidMessage` (reason only) to the recorder when one is present.

**File**: `apps/web/src/features/chat/lobbySession.ts`

- Read `parseRtcDebugFlags(globalThis.location?.search ?? '')` once. Only when it is enabled, create the recorder with a header containing the build commit, `browserFamily(navigator.userAgent)`, the Privacy_Mode preference and `disableDataChannel`. Pass `diagnostics` and `disableDataChannel` to the controller, and expose `diagnostics?: RtcDiagnostics` on `LobbySession`. Guest playground: unchanged.

**File**: `apps/web/vite.config.ts` and `apps/web/src/vite-env.d.ts` (or the existing env typing file)

- `define: { __JOSSCHAT_COMMIT__: JSON.stringify(<git rev-parse --short HEAD, or 'unknown' on any error>) }` plus a `declare const`. If this cannot be done cheaply and safely, the header shows `'unknown'`.

**File**: `apps/web/src/features/chat/RtcDiagnosticsPanel.svelte` (new) and `HomeView.svelte`

- HomeView renders `<RtcDiagnosticsPanel diagnostics={session.diagnostics} />` only when `session.diagnostics` is defined.
- The panel is a fixed, small overlay in a corner, built on a `<details>` element that is collapsed by default (summary "RTC diagnostics", with the event count) and has `aria-label`. When open, it shows the header, candidate counts, selected pair, last failure and a scrollable event list. It subscribes to the recorder only while mounted, at event rate, never per frame. It has a "Copy Diagnostics" button: `navigator.clipboard.writeText(text)` and status "Copied". If the call is missing or rejects, a `readonly` textarea with the text is shown, focused and selected, with status "Clipboard unavailable. Select the text and copy it manually.". It uses `prefers-reduced-motion`-safe styles, does not cover the chat controls when collapsed, and has no layout effect on the M2.5 grid.

**File**: `apps/web/e2e/m2/twoBrowserChat.spec.ts`

- Replace `waitForURL('**/chat')` with `waitForURL((url) => url.pathname === '/')`. Click "I am 18 or older" only when it becomes visible within a short timeout. Keep the `chat-state` and `chat-controls` selectors and all steps.

**File**: `apps/web/e2e/m2/zzProbe.spec.ts`: delete it (untracked).

## Testing Strategy

### Validation Approach

There is no exploration phase: the connection root cause is unknown, so no test can fail on unfixed code for that reason. Tests check three things: (a) the diagnostics behave as specified when enabled, (b) default behavior is unchanged, and (c) no sensitive data leaks. Real-device A/B results are collected manually with `docs/rtc-diagnostics.md`.

### Exploratory Bug Condition Checking

Not applicable (root cause unconfirmed). The real-device A/B procedure plays this role and is recorded separately as manual verification.

### Fix Checking

Example-based only:
```
FOR input IN ['?rtcDebug=1', '?rtcDebug=1&disableDataChannel=1'] DO
  ASSERT diagnostics enabled, events recorded and sanitized
  ASSERT createDataChannel called  <=>  NOT dataChannelDisabled(input)
END FOR
```

### Preservation Checking

Example-based only:
```
FOR input IN ['', '?disableDataChannel=1', '?rtcDebug=0', '?rtcDebug=true'] DO
  ASSERT no recorder, no extra handlers, no getStats, no panel
  ASSERT createDataChannel called once by the Offerer, RTCConfiguration unchanged
END FOR
```
The existing peerConnection, chatController, chatMachine and HomeView tests must pass unmodified.

### Unit Tests

- `diagnostics.test.ts`: flag parsing for each example above. Ring buffer cap of 500 with a `dropped` count and counters kept. Relative timestamps from an injected `now`. `browserFamily` for Pixel 7 and desktop Chrome UA strings. **Leak test**: feed realistic raw SDP, IPv4, IPv6, `*.local` mDNS candidates (host, srflx, relay, tcp), ports, ufrag, a TURN username and credential, a token, a full Match_ID, an email, and errors whose `message` contains an IP, through every recorder entry point and sanitizer. Then assert that `toText()` contains none of those literals and matches no IPv4, IPv6 or `.local` pattern.
- `peerConnection.test.ts`: without diagnostics, the extra handlers stay unset and `getStats` is never called. Offerer with `disableDataChannel` makes no `createDataChannel` call and no `onDataChannel` call, and the offer is still sent. Answerer with `disableDataChannel` leaves `ondatachannel` unset. With diagnostics, SDP ok/fail steps are recorded (error name only), candidates are counted by type and protocol, and the stats poll stops after 5 polls or on `close()`.
- `chatController.test.ts`: with `disableDataChannel`, the interaction is unavailable for both roles and video chat states are unchanged. With diagnostics, the role, sent and received types, error code, close code and `connect-timeout` failure are recorded.

### Property-Based Tests

None. The root cause is unconfirmed and the new code is a bounded recorder with allowlisted fields, so example-based tests cover it. fast-check is reserved for state-machine and protocol invariants.

### Integration Tests

- `homeView.render.test.ts`: there is no panel without `diagnostics`. With it, the panel is collapsed and accessible, Copy calls a mocked `navigator.clipboard.writeText` with `toText()`, and the fallback textarea appears when the clipboard is missing or rejects.
- Playwright: run the repaired `e2e/m2/twoBrowserChat.spec.ts` once (MOCK MEDIA, loopback).
- Manual: two-device A/B on desktop Chrome and Pixel 7 following `docs/rtc-diagnostics.md`, recorded separately from automated results.
