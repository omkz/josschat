# Design Document: M3.1 Cross-Screen Interaction

## Overview

A temporary Throw_Button sends one `fireball-throw` message to the partner over an RTCDataChannel on the existing Peer_Connection. Each screen then plays a fixed-duration CSS/DOM Fireball that flies between the two M2.5 video panels. The receiver starts its animation when the message arrives. There is no clock sync, no timing field and no hit or block decision.

Decisions:

- **Offerer creates the channel, Answerer accepts it.** The Offerer calls `createDataChannel` before its initial offer. The Answerer receives the channel through `ondatachannel`. `bindAnswererSenders` from commit `107b79c` is untouched. The data m-section has no RTP transceiver, so its kind-based lookup is unaffected.
- **DOM overlay, no second Three.js renderer.** The flight is one absolutely positioned element inside `.stage` in `HomeView.svelte`. It is outside the Composite_Canvas, so the Outgoing_Video_Track never carries it. It is also outside the CSS-mirrored preview, so it moves in plain screen coordinates. It reuses the M1 Fireball colours from `engines/render/effects/fireballVisual.ts`. The M1 Fireball code does not change.
- **Reuse the existing architecture.** The design adds one shared schema file, one factory module in `engines/rtc` and one Svelte component. The chat controller owns the interaction session the same way it owns the peer session. There is no event bus, class hierarchy or plugin layer.
- **Bounded state.** Dedup keeps one high-water mark per Match. The rate limit keeps a 5-slot ring. Logging writes at most one line per discard reason per Match.

WebRTC behaviour the design relies on:

- A data channel created before the first offer is negotiated in that offer, and the remote side receives it through the `datachannel` event ([MDN `createDataChannel()`](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/createDataChannel), [MDN `datachannel` event](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/datachannel_event)).
- `ordered: true` without `maxRetransmits` or `maxPacketLifeTime` is reliable and ordered. `send()` throws unless `readyState` is `open`. `bufferedAmount`, `bufferedAmountLowThreshold` and `bufferedamountlow` report the send queue ([MDN `RTCDataChannel`](https://developer.mozilla.org/en-US/docs/Web/API/RTCDataChannel)).
- An ICE restart keeps the SCTP association, so the channel survives `restartIce`. A `fresh` resume builds a new Peer_Connection and therefore a new channel.

## Architecture

```mermaid
sequenceDiagram
  participant A as Throw_Button + chatController (A)
  participant IA as interaction session A
  participant DC as Interaction_Channel
  participant IB as interaction session B
  participant VB as HomeView B
  A->>IA: throwFireball()
  IA->>DC: send {v:1,type:"fireball-throw",matchId,eventId}
  IA-->>A: outgoing flight + "Fireball sent"
  DC->>IB: message
  IB->>IB: receive guards
  IB-->>VB: incoming flight + "Fireball received"
```

Lifecycle:

- **Per Match:** `openPeer` creates one interaction session when the Match ID changes. `closePeer` for that Match and `dispose` dispose it. The Event_Id counter, high-water mark and rate ring live in the session. They survive a peer rebuild within the Match and reset for a new Match (R6.2).
- **Per Peer_Connection:** the session holds one attached channel. `closeActivePeer` calls `interaction.detach()` before `session.close()`, which removes the handlers and closes the channel first (R1.4, R1.5).
- **Chat state gate:** after each `dispatch`, the controller calls `interaction.setConnected(state.kind === 'connected')`. `false` clears both flights and their timers (R6.1).
- **Failure isolation:** channel `close` and `error` change only the interaction status. Interaction code never dispatches a chat event, so the Match, Remote_Video and outgoing tracks keep running (R7.1).

## Components and Interfaces

### `packages/shared/src/interaction.ts` (new, exported from `index.ts`)

```ts
export const INTERACTION_PROTOCOL_VERSION = 1;
export const INTERACTION_CHANNEL_LABEL = 'josschat-interaction';
export const MAX_INTERACTION_MESSAGE_BYTES = 1024;

export const fireballThrowSchema = z.strictObject({
  v: z.literal(INTERACTION_PROTOCOL_VERSION),
  type: z.literal('fireball-throw'),
  matchId: matchIdSchema,                         // from signaling.ts
  eventId: z.number().int().min(1).max(2 ** 31 - 1),
});
export type FireballThrow = z.infer<typeof fireballThrowSchema>;

export type InteractionParseError =
  'not-text' | 'oversize' | 'invalid-json' | 'unsupported-version' | 'unknown-type' | 'invalid-fields';

export function parseInteractionEvent(raw: unknown):
  { ok: true; event: FireballThrow } | { ok: false; reason: InteractionParseError };
export function serializeInteractionEvent(event: FireballThrow): string;
```

`parseInteractionEvent` checks in order: string type (binary frames rejected), size with the existing `utf8ByteLength(text, limit)` before `JSON.parse` (R2.3), JSON, `v`, `type`, then the strict schema, which rejects missing and extra fields (R2.4). The schema has no landmark, media, user or timestamp field (R2.1, R2.2).

### `apps/web/src/engines/rtc/peerConnection.ts` (modify)

- `PeerConnectionLike` gains optional `createDataChannel?(label, init)` and `ondatachannel?`. Existing test mocks compile unchanged. A missing `createDataChannel` means RTCDataChannel is unsupported (R7.5).
- `PeerSessionOptions` gains `onDataChannel?: (channel: RTCDataChannel) => void`.
- Offerer: after the two `addTransceiver` calls and before any `createOffer`, call `createDataChannel(INTERACTION_CHANNEL_LABEL, { ordered: true })` in a `try`, then `onDataChannel(channel)`. If the call is missing or throws, video chat continues without it (R1.1, R1.2, R7.5).
- Answerer: `pc.ondatachannel` passes on only the first channel with the expected label and closes any other. Nothing else in the Answerer path changes (R1.3).
- `close()` sets `pc.ondatachannel = null`.

### `apps/web/src/engines/rtc/interaction.ts` (new)

A factory in the style of `createPeerSession`, with no Svelte or UI imports.

```ts
export const FIREBALL_FLIGHT_MS = 1200;           // ≤ 1500 (R5.2)
export const MAX_BUFFERED_BYTES = 16 * 1024;      // R7.4
export const RATE_LIMIT = { count: 5, windowMs: 1000 }; // R4.5

export type InteractionStatus = 'unsupported' | 'waiting' | 'open' | 'closed';
export type DiscardReason = InteractionParseError
  | 'wrong-channel' | 'stale' | 'paused' | 'rate-limited' | 'duplicate' | 'busy';

export interface InteractionSnapshot {
  readonly status: InteractionStatus;
  readonly available: boolean;      // connected && open && bufferedAmount <= 16 KiB
  readonly sendFailed: boolean;
  readonly outgoing: number | null; // flight id while playing
  readonly incoming: number | null;
}

export interface InteractionSession {
  readonly snapshot: InteractionSnapshot;
  attach(channel: RTCDataChannel | null): void; // null = unsupported
  detach(): void;                               // remove handlers, close channel
  setConnected(connected: boolean): void;       // false clears flights
  throwFireball(): void;
  dispose(): void;
}

export function createInteractionSession(options: {
  matchId: string;
  onChange: (snapshot: InteractionSnapshot, cause?: 'sent' | 'received') => void;
  isPaused?: () => boolean;            // default: document.visibilityState === 'hidden'
  now?: () => number;                  // default: performance.now
  timers?: PeerTimers;                 // existing type
  log?: (reason: DiscardReason) => void; // default: console.warn with reason code only
}): InteractionSession;
```

Receive guards, in order, for each `message` event:

1. The message is not from the attached channel, or the session is detached or disposed: `wrong-channel` (R4.4). Each handler closure captures its own channel.
2. `parseInteractionEvent` fails: its reason (R2.3, R2.4).
3. `matchId` differs, or the session is not connected: `stale` (R4.2).
4. `isPaused()`: `paused` (R4.7).
5. The ring already holds 5 arrivals newer than `now() - 1000`: `rate-limited`. Otherwise record the arrival (R4.5).
6. `eventId <= highestEventId`: `duplicate`. Otherwise store it as the new high-water mark (R4.3). The channel is ordered and senders count up per Match, so one number is enough.
7. `incoming !== null`: `busy` (R4.6).
8. Accept: set `incoming`, start a `FIREBALL_FLIGHT_MS` timer that clears it, call `onChange(snapshot, 'received')` (R4.1, R4.8).

A discard never throws and never changes the snapshot. The session keeps a `Set<DiscardReason>` per Match and logs a reason the first time it occurs, without message contents (R2.6).

`throwFireball()` does nothing while `outgoing !== null` (R3.5) or `!available` (R3.3, R7.2, R7.4). Otherwise it increments the Event_Id, sends the serialized event, starts the outgoing flight and calls `onChange(snapshot, 'sent')` (R3.4). If `send` throws, it sets `sendFailed` and starts no flight (R7.3). The next successful send clears `sendFailed`. The channel's `open`, `close`, `error` and `bufferedamountlow` events (threshold 16 KiB) update `status` and `available` and call `onChange`.

### `apps/web/src/engines/rtc/chatController.ts` (modify)

- `openPeer` recreates the session when `spec.matchId` changes and passes an `onDataChannel` callback to `createPeer`. A Peer_Connection without `createDataChannel` gets `attach(null)`.
- The Offerer may call `onDataChannel` synchronously inside `createPeer`, before `peer = { token, session }` is assigned, so `isCurrent()` would still be false. The callback therefore buffers a channel that arrives before `createPeer` returns, keyed by the local `token`, and `openPeer` attaches it right after assigning `peer`. Later calls attach only if `isCurrent()`. A channel from a stale token, or one buffered when `createPeer` throws, is closed.
- `closeActivePeer` calls `interaction?.detach()` before `active.session.close()`. `closePeer` and `dispose()` also dispose the session.
- After each `dispatch` drain, the controller calls `interaction?.setConnected(...)`.
- `onChange` with `sent` or `received` sets the polite announcement to "Fireball sent" or "Fireball received" through the existing live region (R5.7), then calls `publish()`.
- `ChatUiState` gains `interaction: InteractionSnapshot`. Without a session it uses a frozen idle value (`status: 'waiting'`, `available: false`, no flights).
- `ChatController` gains `throwFireball()`, which forwards to the session. Interaction messages never use `signaling.send` or `request` (R1.6).

### `apps/web/src/features/chat/FireballFlight.svelte` (new)

Props: `direction`, `from`, `to`, `stage` (elements). On mount, it reads the three bounding rectangles and sets `--from-x/--from-y/--to-x/--to-y` to panel centres relative to the stage. A CSS `@keyframes` translates a radial-gradient orb in the `FIREBALL_RENDER` colours over 1200 ms and fades it out. This works in the side-by-side and stacked layouts (R5.1, R5.2, R5.4, R5.5). Under `prefers-reduced-motion: reduce`, the orb stays still and a static glow on the target panel fades within 800 ms (R5.6). The element is `aria-hidden` with `pointer-events: none`.

### `apps/web/src/features/chat/HomeView.svelte` (modify)

- `.stage` gets `position: relative` and binds its element and both `.cell` elements. Inside it, `{#key ui.interaction.outgoing}` and `{#key ui.interaction.incoming}` render a `FireballFlight` while the value is not null. A cleared flight is removed on the next update, within one frame (R5.3, R6.1).
- The Effect_Testing_Section gets a Tester-only "Cross-screen" block with a `testing` tag and `<button aria-disabled={!ui.interaction.available} aria-describedby="throw-hint">Throw Fireball</button>`, which stays in the tab order, plus one hint line from `describeThrowHint` (R3.1 to R3.3, R7.2, R7.3). The button calls `lobby.controller?.throwFireball()` and does not touch the Home_Effect (R3.6).
- `guestUiState` uses the idle `interaction` value. Layout, Control_Bar and Secondary_Panel are otherwise unchanged (R5.8).

### `apps/web/src/features/chat/chatText.ts` and `homeView.fixture.ts` (modify)

`chatText.ts` adds `'Throw Fireball'`, `'Interaction unavailable'`, `'Available while you are connected to a partner'` and `'Fireball could not be sent'`, plus `describeThrowHint(kind, interaction)`. When not connected, it returns the "connected to a partner" text. When connected, it returns the send error if `sendFailed` is set, "Interaction unavailable" if the channel is not available, and `null` otherwise. The fixture adds the `interaction` field and a `throwFireball` stub so existing render tests keep compiling.

## Data Models

| Item | Shape | Bound |
| --- | --- | --- |
| Wire message | `{ v: 1, type: 'fireball-throw', matchId, eventId }` | ≤ 1 KiB (about 80 bytes in practice) |
| `eventId` | integer `1..2^31-1`, sender counter per Match | one high-water mark per Match on the receiver |
| Rate ring | 5 monotonic timestamps | fixed size |
| Logged reasons | `Set<DiscardReason>` | ≤ 12 entries per Match |
| Flights | `outgoing`, `incoming`: `number \| null` | at most one of each |
| Durations | flight 1200 ms, reduced-motion glow 800 ms | local, no clock sync |

## Error Handling

| Condition | Behaviour | Chat impact |
| --- | --- | --- |
| No `createDataChannel`, or it throws | `status: 'unsupported'`, hint "Interaction unavailable" | none (R7.5) |
| Channel not open, closed or `error` | `available: false`, hint "Interaction unavailable" | none; Connection_Status unchanged (R7.1, R7.2) |
| `bufferedAmount > 16 KiB` | `available: false` until `bufferedamountlow` | none (R7.4) |
| `send()` throws | no Outgoing_Throw, hint "Fireball could not be sent" | none (R7.3) |
| Invalid or hostile message | discarded, reason logged once per Match | none (R2.4, R2.6) |
| Unexpected channel on the Answerer | closed immediately | none |
| Peer rebuilt (`fresh`) | old channel detached and closed, new one attached, Match history kept | none (R1.4) |
| ICE restart | channel kept; flights cleared while not `connected` | none |

The interaction module catches every exception from channel APIs.

## Testing

Example-based Vitest only, with mocks confined to tests. No property-based tests (R8.1).

- **Event validation**, `packages/shared/src/interaction.test.ts`: valid event, 1025-byte message rejected before `JSON.parse`, unknown version, unknown type, extra field, round trip (R2).
- **Match isolation**, `apps/web/src/engines/rtc/interaction.test.ts` with a mock channel and fake timers: stale Match ID, duplicate `eventId`, message from a detached channel, and `setConnected(false)` / `dispose` clearing flights, timers and handlers (R4.2 to R4.4, R6).
- **Final checkpoint**, run once: the full existing Vitest suites of `apps/web` (including the unchanged `peerConnection.test.ts` Answerer tests), `apps/api` and `packages/shared`, the type check, and the `apps/web` production build (R1.3, R8.2).
- **Manual verification**, in `docs/m3-1-manual-verification.md` and kept separate from automated results. Two real devices with desktop Chrome as primary: throws in both directions, both split orientations, Next and Stop mid-flight, Reduced_Motion, and a forced channel failure (`channel.close()` from DevTools) with video continuing. Android Chrome AR interaction is best effort; ordinary video chat on Android Chrome is confirmed (R8.3, R8.4).

## Task Grouping

1. Shared schema and validator, with validation tests.
2. Offerer channel creation and Answerer `ondatachannel` in `peerConnection.ts`.
3. `interaction.ts` session and chat-controller wiring, with match-isolation tests.
4. Throw_Button, hint texts and `FireballFlight.svelte` overlay.
5. Final checkpoint and manual verification document.
