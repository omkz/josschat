# M2 manual verification: procedure and results record

Requirement 18. This document holds the real-browser and real-device
procedure for M2 random video chat (tester sign-in, adult attestation,
matchmaking, WebRTC call, moderation and Privacy mode) and its results record.
The M1 playground procedure is in [`manual-verification.md`](manual-verification.md).

## Status

**Not run.** No M2 manual check has been run yet. Every row in the results
record is "not verified". This document contains no measurements and claims
no M2 feature works on any device, browser or network setup.

Rules for this record:

- Only results from real runs with real cameras and microphones count. The
  Playwright project `m2-two-browser-mock-media` (`pnpm test:e2e`) uses
  Chromium's fake camera and fake microphone on one machine and one loopback
  network. It checks app wiring. It is not manual verification, and its
  results are never entered here.
- A row changes from "not verified" to "pass" or "fail" only after the check
  has been performed on the stated devices, browsers and network setup.
- Every entry records device, browser version, date, network setup, check and
  result. "Network setup" names how the two endpoints connect, for example
  "same computer, loopback", "same Wi-Fi", "computer on Wi-Fi, phone on
  mobile data" and whether TURN was configured.
- When a check cannot be performed (for example no TURN server available),
  leave it "not verified" and say why in Notes.
- Never paste passwords, the auth secret, the TURN secret, session cookies,
  SDP or ICE candidates into this document.

## Setup

### Server and tester accounts

1. Follow the README: `pnpm install`, `pnpm setup:models`, copy `.env.example`
   to `.env` and fill it in, then run
   `pnpm --filter @josschat/api db:migrate`.
2. Create two tester accounts, for example:
   ```sh
   pnpm --filter @josschat/api testers create tester-a@example.test
   pnpm --filter @josschat/api testers create tester-b@example.test
   ```
   Enter each password at the hidden prompt. Keep the passwords private.
3. Run `pnpm dev` at the repository root. Confirm that the terminal shows
   both the Vite dev server and the API server starting without a
   configuration or pending-migration error.
4. Record the commit hash (`git rev-parse --short HEAD`) in the Notes of the
   first row you fill in.

### Two browsers on one computer

Two independent sessions are needed, because both tabs of one browser profile
share one session cookie. Use either two browser profiles, or one normal
window and one incognito window.

1. In browser A open <http://localhost:5173/login> and sign in as tester A.
2. In browser B open <http://localhost:5173/login> and sign in as tester B.
3. Record the Chrome version from `chrome://version` and the OS version.
4. Both browsers use the same camera and microphone on one computer. If the
   operating system does not share the camera between browsers, use a second
   camera for browser B, or note the limitation in the affected rows.
5. Use headphones or mute one side to avoid audio feedback.

Network setup for these rows: "same computer, loopback".

### Computer and Android Chrome over the HTTPS tunnel

1. Start an HTTPS tunnel to the Vite dev server on port 5173 only, as
   described in the README section "Mobile testing over HTTPS". Never tunnel
   the API port.
2. Restart `pnpm dev` with `JOSSCHAT_DEV_ALLOWED_HOSTS` set to the tunnel
   hostname.
3. On the computer, sign in as tester A at <http://localhost:5173/login>.
4. On the Android phone, open `https://<tunnel-hostname>/login` in Chrome and
   sign in as tester B.
5. Record the device model, Android version and the Chrome version from
   `chrome://version` on the phone.
6. For checks that need DevTools, connect the phone over USB and use remote
   debugging from desktop Chrome at `chrome://inspect`.
7. When done, stop the tunnel and clear `JOSSCHAT_DEV_ALLOWED_HOSTS`.

Record the actual network setup, for example "computer and phone on the same
Wi-Fi". The cross-network checks (M18, M19) need the phone on a different
network, for example mobile data with Wi-Fi turned off, and a TURN server
configured as described in the README section "TURN relay and Privacy mode".

### Reading the app state

The chat view at `/chat` shows the Chat_State next to the "Chat controls"
heading (for example "Ready", "Searching for a partner", "Connecting to your
partner", "Connected", "Reconnecting", "Chat ended"). The status list shows
the microphone line ("Microphone: on", "Microphone: muted", ...) and the
outgoing video line ("Video: on", "Video: camera off, your partner sees a
blank picture", ...).

To see which connection type a call uses, open `chrome://webrtc-internals`
in the browser under test and look at the selected candidate pair: a local or
remote candidate of type `relay` means the call goes through TURN.

## Procedure

Run each check in both setups unless the check says otherwise. Check IDs
match the results record.

### M01 Sign-in

1. Sign in with each tester account. Expected: the lobby shows "Signed in as
   <email>".
2. Sign in once with a wrong password. Expected: a generic error that does not
   say whether the email exists.

### M02 Adult attestation

1. On the first sign-in of each account, the adult attestation gate appears
   before Start is available. Select "I am 18 or older". Expected: the chat
   controls appear.
2. Sign out and sign in again. Expected: the gate does not appear again for
   the same terms version.

### M03 Match

1. Select Start in both browsers. Expected: both show "Searching for a
   partner", then "Connecting to your partner", then "Connected".
2. Expected: neither side shows the partner's email or any other identity.

### M04 Audio and video in both directions

1. While connected, check that each side sees the other's live video in the
   remote video area.
2. Speak on each side in turn. Expected: the other side hears it.

### M05 Unmirrored outgoing video

1. While connected, hold up text (for example a printed word) or raise your
   right hand on side A.
2. Expected: on side A the local preview may be mirrored; on side B the text
   reads correctly and the raised hand appears on the left of the picture from
   B's view, as a normal camera would show it.
3. Repeat from side B.

### M06 Mute

1. Select Mute on side A. Expected: "Microphone: muted" on A, and B no longer
   hears A. The video continues.
2. Select Unmute. Expected: "Microphone: on" and B hears A again.

### M07 Camera off

1. Select "Turn camera off" on side A. Expected: A shows "Video: camera off,
   your partner sees a blank picture"; B sees a blank picture while the call
   and audio continue.
2. Select "Turn camera on". Expected: B sees A's video again.

### M08 Next

1. While connected, select Next on side A. Expected: A starts searching
   again; B sees "Your partner left" and is put back into the search too.
2. With only two testers, expect no immediate rematch with the same partner
   during the rematch cooldown (5 seconds); after it, the two may match again.

### M09 Stop

1. While connected, select Stop on side A. Expected: A returns to "Ready";
   B sees "Your partner left" and is put back into the search.
2. While searching, select Stop. Expected: the search ends and the state
   returns to "Ready".

### M10 Block

1. While connected, select "Block" on side A, then confirm with Block.
   Expected: the chat ends, A sees "Blocked. You will not be matched with this
   person again" and both sides go back to searching.
2. Expected: A and B are not matched with each other again; both keep
   searching (select Stop on both to end).
3. Clean up with
   `pnpm --filter @josschat/api testers remove-block <emailA> <emailB>`.
   Expected: "Block removed." and the two can match again.

### M11 Report

1. While connected, select "Report" on side A, choose a reason and select
   "Send report". Expected: "Report sent. You will not be matched with this
   person again" and the chat ends.
2. Run `pnpm --filter @josschat/api testers list-reports`. Expected: one line
   with time, both emails, match ID and the chosen reason, and nothing else.
3. Clean up the block that the report created with `remove-block`.

### M12 Signaling reconnect

1. While connected, interrupt the signaling connection of side A for a few
   seconds, for example by turning the computer's network off and on, or by
   setting DevTools Network to Offline and back.
2. Expected: B sees "Your partner is reconnecting". If A returns within the
   reconnect grace (10 seconds), the chat continues or reconnects without a
   new match.
3. Repeat with an interruption longer than 10 seconds. Expected: the chat ends
   on both sides with an explicit message; A sees "The chat ended because the
   connection was lost" when it comes back.

### M13 Tab backgrounding

1. While connected, switch side A to another tab (desktop) or put Chrome in
   the background (Android) for about 10 seconds, then return.
2. Expected: B sees "Partner's video is paused" or a frozen picture while A is
   hidden, not a crash or a silent end; after returning, A sees "Your video
   was paused while this tab was hidden" and video resumes.
3. Record in Notes what B saw while A was hidden.

### M14 Simultaneous Start

1. Select Start in both browsers at the same moment (count down together).
2. Expected: exactly one match forms and both sides reach "Connected" without
   a stuck "Connecting" state.
3. Repeat five times and record the count of successful connections in Notes.

### M15 Session revocation

1. While connected, run
   `pnpm --filter @josschat/api testers revoke-sessions <emailA>`.
2. Expected: A's chat ends, A shows "Signed out" and must sign in again; B's
   chat ends with an explicit message, not a frozen call.
3. Optionally repeat with `disable` (then `enable` to restore the account).
   Expected: sign-in as A fails while disabled.

### M16 Privacy mode without TURN

1. Run the server with `JOSSCHAT_TURN_URLS` and `JOSSCHAT_TURN_SHARED_SECRET`
   empty, restart `pnpm dev` and reload both browsers.
2. Turn "Privacy mode" on in side A and select Start.
3. Expected: A does not start searching and shows "Privacy mode needs a relay
   server, which is unavailable". No direct connection is made.

### M17 Privacy mode with TURN

1. Configure TURN as in the README and restart `pnpm dev`.
2. Turn "Privacy mode" on in side A and select Start on both sides.
3. Expected: the call connects. In `chrome://webrtc-internals` on A, the
   selected candidate pair uses a local candidate of type `relay`.
4. If the relay cannot be reached (for example with a wrong TURN URL),
   expected: "Could not connect through the relay server" and no direct
   connection.

### M18 Connection across different networks through TURN

Computer and Android Chrome setup only, with the phone on a different
network (for example mobile data) and TURN configured.

1. With Privacy mode off on both sides, select Start on both.
2. Expected: the call connects with audio and video in both directions.
3. Record in Notes the candidate type of the selected pair from
   `chrome://webrtc-internals` (on the computer, or on the phone through
   remote debugging).

### M19 Privacy mode across different networks

Same setup as M18, with Privacy mode on for one side. Expected: the call
connects through a `relay` candidate.

## Results record

Every entry starts as "not verified". Fill in a row only after a real run.
Add rows when a check is repeated on another device, browser or network
setup.

### Two browsers on one computer

| ID | Check | Device | Browser version | Date | Network setup | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M01 | Sign-in | not recorded | not recorded | not recorded | not recorded | not verified | |
| M02 | Adult attestation | not recorded | not recorded | not recorded | not recorded | not verified | |
| M03 | Match | not recorded | not recorded | not recorded | not recorded | not verified | |
| M04 | Audio and video in both directions | not recorded | not recorded | not recorded | not recorded | not verified | |
| M05 | Unmirrored outgoing video | not recorded | not recorded | not recorded | not recorded | not verified | |
| M06 | Mute | not recorded | not recorded | not recorded | not recorded | not verified | |
| M07 | Camera off | not recorded | not recorded | not recorded | not recorded | not verified | |
| M08 | Next | not recorded | not recorded | not recorded | not recorded | not verified | |
| M09 | Stop | not recorded | not recorded | not recorded | not recorded | not verified | |
| M10 | Block | not recorded | not recorded | not recorded | not recorded | not verified | |
| M11 | Report | not recorded | not recorded | not recorded | not recorded | not verified | |
| M12 | Signaling reconnect | not recorded | not recorded | not recorded | not recorded | not verified | |
| M13 | Tab backgrounding | not recorded | not recorded | not recorded | not recorded | not verified | |
| M14 | Simultaneous Start | not recorded | not recorded | not recorded | not recorded | not verified | |
| M15 | Session revocation | not recorded | not recorded | not recorded | not recorded | not verified | |
| M16 | Privacy mode without TURN | not recorded | not recorded | not recorded | not recorded | not verified | |
| M17 | Privacy mode with TURN | not recorded | not recorded | not recorded | not recorded | not verified | |

### Computer and Android Chrome over the HTTPS tunnel

| ID | Check | Device | Browser version | Date | Network setup | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M01 | Sign-in | not recorded | not recorded | not recorded | not recorded | not verified | |
| M02 | Adult attestation | not recorded | not recorded | not recorded | not recorded | not verified | |
| M03 | Match | not recorded | not recorded | not recorded | not recorded | not verified | |
| M04 | Audio and video in both directions | not recorded | not recorded | not recorded | not recorded | not verified | |
| M05 | Unmirrored outgoing video | not recorded | not recorded | not recorded | not recorded | not verified | |
| M06 | Mute | not recorded | not recorded | not recorded | not recorded | not verified | |
| M07 | Camera off | not recorded | not recorded | not recorded | not recorded | not verified | |
| M08 | Next | not recorded | not recorded | not recorded | not recorded | not verified | |
| M09 | Stop | not recorded | not recorded | not recorded | not recorded | not verified | |
| M10 | Block | not recorded | not recorded | not recorded | not recorded | not verified | |
| M11 | Report | not recorded | not recorded | not recorded | not recorded | not verified | |
| M12 | Signaling reconnect | not recorded | not recorded | not recorded | not recorded | not verified | |
| M13 | Tab backgrounding | not recorded | not recorded | not recorded | not recorded | not verified | |
| M14 | Simultaneous Start | not recorded | not recorded | not recorded | not recorded | not verified | |
| M15 | Session revocation | not recorded | not recorded | not recorded | not recorded | not verified | |
| M16 | Privacy mode without TURN | not recorded | not recorded | not recorded | not recorded | not verified | |
| M17 | Privacy mode with TURN | not recorded | not recorded | not recorded | not recorded | not verified | |
| M18 | Connection across different networks through TURN | not recorded | not recorded | not recorded | not recorded | not verified | |
| M19 | Privacy mode across different networks | not recorded | not recorded | not recorded | not recorded | not verified | |
