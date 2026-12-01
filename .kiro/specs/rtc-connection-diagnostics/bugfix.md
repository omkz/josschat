# Bugfix Requirements Document

## Introduction

On `main` (aa85803), desktop Chrome and a Pixel 7 on the same Wi-Fi end every match with "Could not connect to your partner". The known-good baseline is 107b79c. The suspect commits are f0ef466 (M2.5, UI only, no RTC changes), 285adac (M3.1 DataChannel) and 0547fa2 (M3.2).

Investigation so far:

- The only RTC change since the baseline is that the Offerer creates the `josschat-interaction` DataChannel before the first offer, plus the Answerer's `ondatachannel` handler. `bindAnswererSenders` (the 107b79c Answerer fix) is unchanged.
- Headless Chrome measurement: with the channel, the encoded offer grows from 6046 to 6671 bytes (limit 15000), and local candidates go from 4 to 6 (the balanced bundle policy adds a third transport).
- Loopback two-browser A/B test with `createDataChannel` removed by script injection: both variants reach Connected. The Offerer sent 12 ICE messages with the channel and 8 without, with no signaling errors.
- No TURN server is configured in `.env` (STUN only).

The root cause is **not confirmed**, and the loopback runs cannot reproduce the real-device failure. This spec therefore delivers opt-in, privacy-safe connection diagnostics and a DataChannel A/B switch that can be used on the real devices. It does not change connection behavior. It also repairs the stale M2 two-browser e2e spec and removes a temporary probe file left over from the investigation.

Because the root cause is unconfirmed, this spec has **no bug-condition exploration property test and no fix-checking property tests**. Validation uses ordinary example-based Vitest tests and one Playwright run.

## Bug Analysis

### Current Behavior (Defect)

1.1 WHEN a Desktop Chrome tester and a Pixel 7 tester on the same Wi-Fi are matched THEN the system ends the match with "Could not connect to your partner", and neither device offers any way to see why

1.2 WHEN a developer needs to compare the connection with and without the Interaction_Channel on real devices THEN the system offers no supported switch, so the comparison needs script injection, which is not possible on the Pixel 7 without remote DevTools

1.3 WHEN connection details are needed from the Pixel 7 THEN the system provides no on-device way to collect them, because nothing is recorded or shown and remote DevTools is not available

1.4 WHEN `apps/web/e2e/m2/twoBrowserChat.spec.ts` runs THEN the test fails before matchmaking, because it waits for the URL `/chat` while sign-in now lands on the M2.5 Home_View at `/`

1.5 WHEN the working tree is inspected THEN it contains the temporary untracked probe `apps/web/e2e/m2/zzProbe.spec.ts`, which Playwright picks up as a spec

### Expected Behavior (Correct)

2.1 WHEN the page URL contains the query parameter `rtcDebug=1` THEN the system SHALL enable connection diagnostics for that page load

2.2 WHEN the page URL contains both `rtcDebug=1` and `disableDataChannel=1` THEN the system SHALL disable the Interaction_Channel through the existing "unsupported" path: the Offerer creates no DataChannel, the interaction reports unavailable, video chat continues, and negotiation is otherwise unchanged

2.3 WHEN `disableDataChannel=1` is present without `rtcDebug=1` THEN the system SHALL ignore it

2.4 WHEN diagnostics are enabled and the tester is signed in THEN the system SHALL show a collapsible diagnostic panel over the Home_View that does not break the M2.5 layout, uses English text, is keyboard and screen-reader accessible, and offers a "Copy Diagnostics" button

2.5 WHEN "Copy Diagnostics" is activated THEN the system SHALL copy the diagnostics text with the Clipboard API, and WHEN the Clipboard API is unavailable or fails THEN the system SHALL show the text in a read-only, pre-selected textarea for manual copying, and SHALL state which of the two happened

2.6 WHEN diagnostics are enabled THEN the system SHALL record, each with a relative timestamp in milliseconds since diagnostics start:
- the role (Offerer or Answerer) and Negotiation_Generation of each peer session
- each SDP step (createOffer, createAnswer, setLocalDescription, setRemoteDescription) as ok or failed, with the error name only
- ICE gathering state, ICE connection state, connection state and signaling state transitions
- local and remote ICE candidate counts grouped by candidate type (host, srflx, prflx, relay) and protocol (udp, tcp)
- the selected candidate pair's local and remote candidate type and transport protocol, read with a bounded `getStats` poll after connected or on failure
- signaling message types sent and received, and server error codes
- connection failure reasons (connect-timeout, ice-failed, negotiation-error, relay-failed) and signaling socket close codes
- a header with build commit (when available), browser family and major version only (for example "Chrome Android 13x"), the Privacy_Mode state, and whether the DataChannel was disabled

2.7 WHEN diagnostics are recorded, shown or copied THEN the system SHALL NOT include raw SDP, ICE candidate strings, IP addresses, mDNS hostnames, ports, `usernameFragment`, ICE credentials, TURN secrets, tokens, full Match_IDs (only a short non-reversible hash), emails or other personal information

2.8 WHEN diagnostics are enabled THEN the system SHALL keep at most 500 events in a ring buffer (oldest dropped, with a dropped-event count) and SHALL NOT send diagnostics to the server or write them to the console

2.9 WHEN `apps/web/e2e/m2/twoBrowserChat.spec.ts` runs THEN the system SHALL sign in through the M2.5 flow (landing on `/`, attestation when shown) and SHALL pass its existing match, Next, Stop and Block steps

2.10 WHEN the change is complete THEN the system SHALL no longer contain `apps/web/e2e/m2/zzProbe.spec.ts`

### Unchanged Behavior (Regression Prevention)

3.1 WHEN the URL has no `rtcDebug=1` THEN the system SHALL CONTINUE TO run with no diagnostics recorder, no extra RTC event handlers, no `getStats` calls and no panel, and no other path (storage, environment, server message) SHALL enable diagnostics

3.2 WHEN diagnostics are enabled without `disableDataChannel=1` THEN the system SHALL CONTINUE TO create and negotiate the Interaction_Channel exactly as before

3.3 WHEN any peer session is created, with or without diagnostics THEN the system SHALL CONTINUE TO use the same RTCConfiguration (bundle policy, ICE servers, ICE transport policy), the same connect and ICE restart timeouts, the same fixed Offerer/Answerer roles and the same offer/answer/ICE message flow

3.4 WHEN the Answerer applies the remote offer THEN the system SHALL CONTINUE TO bind its senders to the offer's transceivers with `bindAnswererSenders` before creating the answer

3.5 WHEN a tester uses the Home_View (guest or tester mode) without diagnostics THEN the system SHALL CONTINUE TO show the M2.5 layout, chat controls, notices, fireball interaction and moderation exactly as before

3.6 WHEN RTC errors occur THEN the system SHALL CONTINUE TO keep SDP, ICE candidates and media out of logs, and the existing `onEffectError` console message SHALL stay limited to the effect type
