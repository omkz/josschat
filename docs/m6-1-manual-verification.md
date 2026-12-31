# M6.1 manual verification: procedure and results record

Task 5 of the M6.1 text chat and emoji spec (`.kiro/specs/m6-1-text-chat-emoji/`).

## Status

**Manual checks: not run.** Every result below is "pending". Automated tests
cover the code paths (see "Automated coverage"); they cannot confirm IME
input or how emoji render with real fonts.

Rules for this record:
- Only runs in real desktop browsers count.
- Every entry records device, browser version, date, check and result.
- Never paste message contents from a real conversation, passwords, session
  cookies, SDP or ICE candidates into this document.

## Setup

Two tester accounts in two desktop Chrome windows or profiles, `pnpm dev`,
`http://localhost:5173/`. Start both and wait for "Connected". The chat panel
is the column beside the video.

## Checks

| ID | Check | Expected | Result |
| --- | --- | --- | --- |
| T01 | Type a message and press Enter. | It appears on both sides, marked You and Partner; the input clears. | pending |
| T02 | Shift+Enter, then Enter. | A newline in the draft; the message keeps its line break. | pending |
| T03 | Type Japanese or Chinese with an IME; press Enter to confirm the candidate. | Confirming the composition does not send; the next Enter sends. | pending |
| T04 | Send emoji, including skin tones and flags (👋🏽 🇯🇵 👨‍👩‍👧). | They render the same on both sides. | pending |
| T05 | Send `<b>x</b>` and a URL. | Shown as plain text: no bold, no link. | pending |
| T06 | Paste 600 characters. | The input stops at 500 and shows "0 characters left". | pending |
| T07 | Send 6 messages within 5 s. | The 6th shows the slow-down notice and stays in the input. | pending |
| T08 | Send only spaces. | Nothing is sent. | pending |
| T09 | Press Next, or Stop and Start into a new Match. | Both histories and the draft clear. | pending |
| T10 | Disconnect one side's network briefly, then reconnect within the grace period. | The history stays and chat works again. | pending |
| T11 | Reload one side's page during a Match and rejoin it. | New messages from the reloaded side appear on the other side. | pending |
| T12 | Report and block from the moderation controls during a chat. | Both work as before; no message text in the network request. | pending |
| T13 | Throw a Fireball (gesture combo) while chatting. | The Fireball crosses as before. | pending |

## Results

| Date | Device | Browser | Checks | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

## Automated coverage (not manual results)

- `packages/shared/src/textChat.test.ts`: protocol, 500 code points of 4-byte emoji and of 6-byte JSON escapes under the size limit, whitespace-only and oversize rejection.
- `engines/rtc/textChat.test.ts`: send results, receive validation, rate limits, history cap, history kept across a peer rebuild, a restarted messageId sequence accepted after a rebuild, an ICE restart keeping the channel, late events ignored.
- `engines/rtc/peerConnection.test.ts`, `chatController.test.ts`: both channels negotiated, label routing, history across a rebuild, clearing and late messages after a Match ends, the Fireball still sent.
- `features/chat/ChatPanel.svelte.test.ts`, `homeView.render.test.ts`: Enter, Shift+Enter, IME composition, limits, escaping, drafts, disabled reasons, Tester_Mode only.
- `e2e/m2/textChat.spec.ts`: text and emoji both ways with MOCK MEDIA, the Interaction_Channel open next to the Chat_Channel, history cleared on Next.
