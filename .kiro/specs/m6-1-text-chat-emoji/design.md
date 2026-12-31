# Design Document

## Overview

Text chat mirrors the M3.1 Interaction_Channel: a shared protocol, a per-Match session owning one DataChannel, and routing in the chat controller. It adds a second channel on the same Peer_Connection.

## Components

### Protocol (`packages/shared/src/textChat.ts`)

- `CHAT_CHANNEL_LABEL = "josschat-chat"`, version 1.
- Strict Zod schema `{ v, type: "chat", matchId, messageId, text }`.
- `text`: 1–500 code points (PROVISIONAL), not whitespace-only.
- `parseChatMessage` checks the byte size before JSON, then version, type and schema, and never throws.
- **Size:** `MAX_CHAT_MESSAGE_BYTES = 4096`. 500 code points take at most 2,000 UTF-8 bytes as emoji, or 3,000 bytes as 6-byte JSON escapes (control characters, lone surrogates), plus an envelope under 200 bytes. A test serializes the worst cases at 500 code points.

### Session (`engines/rtc/textChat.ts`)

`createTextChatSession({ matchId, now, onChange })` with `attach`, `detach` and `dispose`, like the `InteractionSession`.
- **Send:** `send(text)` returns `"sent" | "empty" | "too-long" | "rate-limited" | "not-open" | "failed"`. Channel calls are wrapped, so they never throw (Requirement 4.1).
- **Receive:** drops invalid messages, another `matchId`, repeated or older `messageId`s, and messages over the rate limit.
- **Rate limit:** 5 messages per 5 s (PROVISIONAL), one ring each way.
- **Snapshot:** `{ status, messages }`, keeping the last 200 messages as `{ id, from: "self" | "partner", text }`.
- **Lifetime:** one session per Match, so messages, ids and rate rings start empty on a Match change (Requirements 3.1, 3.3). A successful reconnect within the same Match rebuilds the Peer_Connection but keeps the session: `detach` the old channel, `attach` the new one, and the history stays.
- **Reconnects:** an ICE restart keeps the Peer_Connection and its channel, so nothing changes. A peer rebuild delivers a new channel to the same session. Duplicate and order checks on `messageId` apply per attached channel and restart on each `attach`. A partner who reloaded the page and rejoined the same Match starts a fresh `messageId` sequence on the new channel, and its first messages are accepted. A reliable, ordered channel never duplicates, so this loses no protection.
- **Late events:** `detach` and `dispose` remove the channel handlers and bump a generation. Messages, `open` or `close` events and callbacks from an older channel or a disposed session are ignored, and messages with another `matchId` are dropped.
- **Privacy:** text is never logged.

### Peer_Connection

- **Offerer:** creates the Chat_Channel (`ordered: true`) after the Interaction_Channel, before the first offer. Each creation is wrapped separately.
- **Answerer:** accepts the first channel per known label and closes repeats and unknown labels.
- **Diagnostics switch:** `disableDataChannel` skips both channels.

### Chat controller

- **Session lifecycle:** `textChatFor(matchId)` and `disposeTextChat()`, beside `interactionFor`, on the same Match transitions.
- **Channels:** the early-channel hold becomes one slot per label, and channels are routed by `channel.label`.
- **API:** `sendChatMessage(text)` and `snapshot.textChat`.

### Chat_Panel (`features/chat/ChatPanel.svelte`)

Beside the remote video, Tester_Mode only.
- **Messages:** a polite live list. Svelte interpolation escapes the text, shown with `white-space: pre-wrap`. No `{@html}`, no links (Requirement 2.1).
- **Input:** a `<textarea>` trimmed to 500 code points, with a remaining count.
- **Keys:** Enter without Shift sends, unless `event.isComposing` or `keyCode === 229` (IME).
- **Draft:** cleared only on `"sent"`. Other results keep it and show a notice (Requirement 2.5). It is also cleared on a Match change.
- **Closed channel:** the input is disabled with a reason while the channel is not open.

## Error handling

- **Missing or failed channel:** status `"unsupported"` or `"closed"`, and video, audio and Fireball continue.
- **Moderation:** report and block payloads are unchanged and never include text.

## Testing

- **Unit:**
  - protocol, including emoji code points and whitespace-only text;
  - session send results, validation, rate limits, dedup and a new session per Match;
  - creation and acceptance of both channels;
  - controller routing;
  - ChatPanel keys, IME, the counter, escaping and drafts.
- **E2E (M2, MOCK MEDIA):** two testers exchange text and emoji, messages clear on Next, and the Fireball still works.
- **Manual:** IME input and emoji rendering on desktop Chrome.
