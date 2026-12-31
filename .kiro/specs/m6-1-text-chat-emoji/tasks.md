# Implementation Plan: M6.1 Text Chat & Emoji

## Overview

Work happens on `staging`; `main` is never modified. No backend, database or dependency change. Each task runs its own and the touched modules' tests. Full suites run in task 5.

## Tasks

- [x] 1. Chat protocol (`packages/shared/src/textChat.ts`)
  - Add `CHAT_CHANNEL_LABEL`, version 1, `MAX_CHAT_CODE_POINTS = 500` (PROVISIONAL) and `MAX_CHAT_MESSAGE_BYTES = 4096`.
  - Add a strict schema `{ v, type: "chat", matchId, messageId, text }`: text of 1–500 code points that is not whitespace-only.
  - Add `parseChatMessage`, which checks the size before JSON and never throws, and `serializeChatMessage`.
  - Tests:
    - 500 four-byte emoji and 500 control characters (6-byte escapes) both serialize under the limit and parse back;
    - 501 code points, whitespace-only text, oversize frames, bad JSON, version, type and unknown fields are rejected.
  - _Requirements: 1.3, 2.2, 2.4_

- [x] 2. Text chat session (`apps/web/src/engines/rtc/textChat.ts`)
  - `createTextChatSession({ matchId, now, onChange })` with `attach`, `detach`, `dispose`, `send(text)` and a snapshot, modelled on `interaction.ts`.
  - **Send:** returns `sent`, `empty`, `too-long`, `rate-limited`, `not-open` or `failed`, and never throws.
  - **Receive:** drops invalid messages, another `matchId`, repeated or older ids, and messages over the inbound rate.
  - **Limits:** 5 messages per 5 s each way (PROVISIONAL), and the last 200 messages kept.
  - **Late events:** a generation guard ignores events and callbacks from a detached channel or a disposed session.
  - Tests:
    - every send result, and the limits in both directions;
    - a detach and re-attach keeps the history;
    - late messages and events from an old channel or after dispose are ignored;
    - text never appears in logs.
  - _Requirements: 1, 2.2, 2.4, 2.5, 3, 4.1, 4.3_

- [x] 3. Channel wiring (`peerConnection.ts`, `chatController.ts`)
  - **Offerer:** creates the Chat_Channel after the Interaction_Channel, each creation wrapped separately.
  - **Answerer:** accepts the first channel per known label and closes repeats and unknown labels.
  - `disableDataChannel` skips both channels.
  - **Controller:**
    - `textChatFor` and `disposeTextChat` on the same Match transitions as the interaction session;
    - the early-channel hold gets one slot per label;
    - channels are routed by label;
    - `sendChatMessage` and `snapshot.textChat`.
  - Tests:
    - both channels are negotiated, and one failing leaves the other and video;
    - a reconnect within the Match keeps the history; Next or a new Match clears it;
    - a channel from an old peer token is closed, not attached.
  - _Requirements: 3, 4.1, 4.2_

- [x] 4. Chat panel (`apps/web/src/features/chat/ChatPanel.svelte`)
  - In HomeView, beside the remote video, Tester_Mode only.
  - **Messages:** a polite live list, escaped text with `pre-wrap`, no `{@html}` or links.
  - **Input:** a textarea trimmed to 500 code points, with a remaining count.
  - **Keys:** Enter sends; Shift+Enter, `isComposing` and `keyCode === 229` do not.
  - **Draft:** cleared only on `sent` and on a Match change. Other results keep the text and show a notice.
  - **Closed channel:** the input is disabled with a reason.
  - Render tests for each rule, including markup-looking text shown literally.
  - _Requirements: 1, 2.1, 2.3, 2.5, 3.2, 3.3_

- [x] 5. Verification
  - E2E (M2, MOCK MEDIA): two testers exchange text and emoji both ways, the history clears on Next, and the Fireball still crosses.
  - Run `test`, `typecheck` and `build` for web and shared, and the M1 and M2 e2e projects.
  - Add `docs/m6-1-manual-verification.md` (manual checks pending) for IME input, emoji rendering, rate and length notices, and report and block.
  - _Requirements: 1–4_
