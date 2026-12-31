# Requirements Document

## Introduction

M6.1 adds plain-text chat with Unicode emoji to a connected Match, desktop first, peer to peer. No backend, database or dependency changes.

**Decisions (approved):**
1. **Channel:** `josschat-chat`, reliable and ordered, created like the Interaction_Channel (by the offerer, before the first offer). The answerer accepts one channel per known label.
2. **Limits (PROVISIONAL):** 500 Unicode code points per message, and 5 messages per 5 s.
3. **Moderation:** reports keep sending metadata only, never message text.
4. **Scope:** only in a connected Match; guests have no chat.

## Glossary

- **Chat_Channel**: the `josschat-chat` DataChannel.
- **Chat_Panel**: messages and input beside the video.

## Requirements

### Requirement 1: Send and receive

1. WHEN the user presses Enter in a non-empty input, THE Web_App SHALL send and clear it. Shift+Enter SHALL insert a newline. Enter during IME composition SHALL NOT send.
2. Messages SHALL show in order, marked as yours or the partner's.
3. Emoji SHALL be sent as plain Unicode, with no picker or conversion.

### Requirement 2: Safety and limits

1. Messages SHALL render as text only, never HTML or links.
2. Messages SHALL be versioned and validated; the receiver SHALL drop malformed, oversized or over-rate ones.
3. The input SHALL stop at the length limit and show the remaining count; over the rate limit it SHALL show a notice.
4. Whitespace-only messages SHALL be rejected by sender and receiver.
5. WHEN sending fails, the input SHALL keep its text.

### Requirement 3: Lifecycle

1. Messages SHALL be cleared when the Match ends (including Next or a failed reconnect) and on a new Match. They SHALL never be stored.
2. WHILE the Chat_Channel is closed, the input SHALL be disabled with a reason.
3. On a Match change, the draft SHALL be cleared and rate limits reset.

### Requirement 4: Preservation

1. A Chat_Channel failure SHALL NOT affect video, audio, the Interaction_Channel or the Fireball.
2. Report and block SHALL work as before.
3. Message text SHALL never be logged or sent to the server.
