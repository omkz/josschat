# Requirements Document

## Introduction

M3.1 validates real-time cross-screen AR interaction between two matched JossChat Testers. A temporary "Throw Fireball" button in the Secondary_Panel sends a small, validated Interaction_Event to the current partner over an RTCDataChannel on the existing Peer_Connection. Both screens then play a Fireball animation that travels between the Local_Panel and the Remote_Panel of the M2.5 split-screen Video_Stage. Interaction works in both directions.

This milestone is a button-triggered connectivity and rendering test. The receiver renders every accepted fireball and makes no hit or block decision. The video chat must keep working when the Interaction_Channel is unavailable.

The work builds on the existing `engines/rtc` Peer_Connection and chat controller, the M1 Fireball visuals in `engines/render/effects`, the M2.5 Home_View, and the versioned Zod schemas in `packages/shared`. It preserves the Answerer fix from commit `107b79c` and the M2.5 split-screen layout.

Out of scope: gesture activation of the cross-screen fireball, secret gesture combos, Shield collision or blocking, hit/block decisions, scoring, a Spellbook, additional effects, a separate multiplayer server, server relay of Interaction_Events, transmission of tracking landmarks, and any change to public matchmaking.

## Glossary

- **Web_App**: The `apps/web` Svelte 5 + Vite application.
- **Interaction_Channel**: The RTCDataChannel that carries Interaction_Events between the two peers of one Match, created on the existing Peer_Connection.
- **Interaction_Event**: A versioned JSON message sent over the Interaction_Channel. In M3.1 the only event type is Fireball_Throw.
- **Fireball_Throw**: The Interaction_Event that tells the partner a Fireball was thrown. Fields: protocol version, event type, Match ID and a per-sender Event_Id only. It carries no timing data; each screen plays a fixed-duration animation that starts when the event is sent or received.
- **Event_Id**: An identifier unique per sender within one Match, used to discard duplicate Interaction_Events.
- **Event_Validator**: The shared schema-based validator in `packages/shared` that accepts or rejects a raw Interaction_Channel message.
- **Interaction_Controller**: The Web_App component that owns the Interaction_Channel for the current Match, sends and receives Interaction_Events, and drives the Cross_Screen_Animation.
- **Cross_Screen_Animation**: The Fireball animation drawn on a local overlay above the Video_Stage that travels from one panel to the other.
- **Outgoing_Throw**: A Cross_Screen_Animation that travels from the Local_Panel to the Remote_Panel.
- **Incoming_Throw**: A Cross_Screen_Animation that travels from the Remote_Panel to the Local_Panel.
- **Throw_Button**: The temporary "Throw Fireball" testing control inside the Secondary_Panel.
- **Stale_Event**: An Interaction_Event whose Match ID differs from the current Match, that arrives when no Match is connected, or that arrives after the Peer_Connection that carried the event was closed.
- **Home_View**, **Tester_Mode**, **Video_Stage**, **Local_Panel**, **Remote_Panel**, **Secondary_Panel**, **Effect_Testing_Section**, **Connection_Status**, **Control_Bar**: As defined in the M2.5 spec.
- **Match**, **Chat_State**, **Signaling_Socket**, **Peer_Connection**, **Answerer**, **Offerer**, **Composite_Canvas**, **Outgoing_Video_Track**, **Local_Preview**, **Remote_Video**, **Tester**, **Reduced_Motion**, **Paused_State**: As defined in the M1 and M2 specs.

## Requirements

### Requirement 1: Interaction_Channel lifecycle

**User Story:** As a Tester in a Match, I want a direct data link to my partner, so that interaction events reach my partner without a game server.

#### Acceptance Criteria

1. WHEN a Peer_Connection is created for a Match, THE Interaction_Controller SHALL set up exactly one Interaction_Channel on that Peer_Connection as part of the initial negotiation, with no additional renegotiation.
2. THE Interaction_Channel SHALL be ordered and reliable and SHALL carry only Interaction_Events.
3. THE Web_App SHALL keep the Answerer behavior from commit `107b79c`, and the existing tests in `peerConnection.test.ts` SHALL pass.
4. WHEN the Peer_Connection is replaced by a fresh Peer_Connection for the same Match, THE Interaction_Controller SHALL close the previous Interaction_Channel and use the Interaction_Channel of the fresh Peer_Connection.
5. WHEN the Match ends, the Tester activates Next or Stop, or the Home_View is left, THE Interaction_Controller SHALL close the Interaction_Channel and remove its event listeners before the Peer_Connection is closed.
6. THE Web_App SHALL send Interaction_Events only over the Interaction_Channel, with no Interaction_Event traffic through the Signaling_Socket or the API.

### Requirement 2: Fireball_Throw protocol and validation

**User Story:** As the developer, I want every interaction message to be versioned, small and validated, so that malformed or hostile input cannot affect the receiving screen.

#### Acceptance Criteria

1. THE Event_Validator SHALL define the Fireball_Throw schema in `packages/shared` with a protocol version field, an event type field, the Match ID and the Event_Id, and no timing fields.
2. THE Fireball_Throw schema SHALL exclude tracking landmarks, media data, user identifiers other than the Match ID, and absolute wall-clock timestamps.
3. THE Event_Validator SHALL reject any message larger than 1 KiB before parsing.
4. IF a received message is not valid JSON, has an unknown protocol version, has an unknown event type or has unknown or missing fields, THEN THE Interaction_Controller SHALL discard the message, leave the Cross_Screen_Animation state unchanged and keep the Match connected.
5. FOR ALL valid Fireball_Throw values, serializing and then validating SHALL produce an equal Fireball_Throw value.
6. THE Interaction_Controller SHALL log discarded messages by reason code only, without message contents.

### Requirement 3: Throw_Button

**User Story:** As a Tester, I want a temporary button to throw a fireball at my partner, so that I can test cross-screen interaction before gesture activation exists.

#### Acceptance Criteria

1. WHILE the Home_View is in Tester_Mode, THE Secondary_Panel SHALL show the Throw_Button in the Effect_Testing_Section, labelled as a testing feature.
2. WHILE the Chat_State is connected and the Interaction_Channel is open, THE Throw_Button SHALL be available.
3. WHILE the Chat_State is not connected or the Interaction_Channel is not open, THE Throw_Button SHALL be marked unavailable with `aria-disabled`, stay in the tab order, and show a one-line reason.
4. WHEN the Tester activates the available Throw_Button, THE Interaction_Controller SHALL send one Fireball_Throw to the partner and start one Outgoing_Throw.
5. WHILE an Outgoing_Throw is playing, THE Interaction_Controller SHALL ignore further Throw_Button activations.
6. THE Throw_Button SHALL work with the current Home_Effect set to None, Ghost or Spell, and SHALL leave the Home_Effect unchanged.

### Requirement 4: Receiving a Fireball_Throw

**User Story:** As a Tester, I want to see my partner's fireball arrive on my screen, so that the interaction feels shared.

#### Acceptance Criteria

1. WHEN the Interaction_Controller receives a valid Fireball_Throw for the current Match, THE Interaction_Controller SHALL start one Incoming_Throw.
2. IF a Fireball_Throw is a Stale_Event, THEN THE Interaction_Controller SHALL discard the Fireball_Throw.
3. IF a Fireball_Throw repeats an Event_Id already received in the current Match, THEN THE Interaction_Controller SHALL discard the duplicate Fireball_Throw.
4. IF a Fireball_Throw arrives on an Interaction_Channel that does not belong to the current Peer_Connection, THEN THE Interaction_Controller SHALL discard the Fireball_Throw.
5. IF more than 5 Fireball_Throw events arrive within 1 second, THEN THE Interaction_Controller SHALL discard the excess events.
6. WHILE an Incoming_Throw is playing, THE Interaction_Controller SHALL discard further Fireball_Throw events, so that at most one Incoming_Throw plays at a time.
7. WHILE the page is in the Paused_State, THE Interaction_Controller SHALL discard received Fireball_Throw events.
8. THE receiving Web_App SHALL render every accepted Fireball_Throw as an Incoming_Throw, with no hit or block decision.

### Requirement 5: Cross_Screen_Animation

**User Story:** As a Tester, I want the fireball to visibly fly from one video panel into the other, so that both of us see it cross between screens.

#### Acceptance Criteria

1. THE Cross_Screen_Animation SHALL show a Fireball that travels from the centre of the source panel to the centre of the target panel of the Video_Stage, in both the side-by-side and the stacked M2.5 layouts.
2. THE Cross_Screen_Animation SHALL complete within 1.5 seconds and then remove all of its visuals.
3. THE Web_App SHALL draw the Cross_Screen_Animation on a local overlay above the Video_Stage, outside the Composite_Canvas, so that the Outgoing_Video_Track carries no Cross_Screen_Animation visuals.
4. THE Cross_Screen_Animation SHALL reuse the existing Fireball look from `engines/render/effects` where practical, without changing the M1 Fireball behavior in the Playground.
5. THE Cross_Screen_Animation SHALL travel in screen coordinates that ignore the Local_Preview mirroring.
6. WHILE Reduced_Motion is active, THE Web_App SHALL replace the travelling Fireball with a static glow on the target panel that lasts at most 1 second.
7. WHEN a Cross_Screen_Animation starts, THE Home_View SHALL announce "Fireball sent" or "Fireball received" through the existing polite live region.
8. THE Web_App SHALL keep the M2.5 split-screen layout, Control_Bar and Secondary_Panel behavior unchanged apart from the Throw_Button.

### Requirement 6: Match isolation and cleanup

**User Story:** As a Tester, I want fireballs from a previous partner never to appear in a new chat, so that each Match is isolated.

#### Acceptance Criteria

1. WHEN the Match ends, the Tester activates Next or Stop, the Chat_State changes to a state other than connected, or the Home_View is left, THE Interaction_Controller SHALL remove every playing Cross_Screen_Animation within one rendered frame.
2. WHEN a new Match starts, THE Interaction_Controller SHALL start with an empty Event_Id history and an empty rate-limit window.
3. WHEN the Interaction_Controller is disposed, THE Interaction_Controller SHALL cancel its animation frames, timers and listeners and release its overlay resources.

### Requirement 7: Channel failure without chat disruption

**User Story:** As a Tester, I want the video chat to continue when interaction is unavailable, so that a data-channel problem never ends my call.

#### Acceptance Criteria

1. IF the Interaction_Channel fails to open, closes or reports an error during a Match, THEN THE Web_App SHALL keep the Match, the Remote_Video and the Outgoing_Video_Track running.
2. IF the Interaction_Channel is not open during a connected Match, THEN THE Secondary_Panel SHALL show "Interaction unavailable" next to the Throw_Button, and THE Connection_Status SHALL stay unchanged.
3. IF sending a Fireball_Throw fails, THEN THE Interaction_Controller SHALL cancel the Outgoing_Throw and show a one-line send error next to the Throw_Button.
4. WHILE the Interaction_Channel send buffer holds more than 16 KiB, THE Interaction_Controller SHALL treat the Throw_Button as unavailable.
5. WHERE the browser lacks RTCDataChannel support, THE Web_App SHALL run the video chat as in M2.5 and SHALL mark the Throw_Button unavailable with the reason "Interaction unavailable".

### Requirement 8: Verification

**User Story:** As the developer, I want focused automated checks and real-device results, so that the test feature is trustworthy without excess test code.

#### Acceptance Criteria

1. THE implementation SHALL add focused unit tests for the Event_Validator (valid event, oversize message, unknown version, unknown type, extra field, round trip) and for Match isolation (Stale_Event, duplicate Event_Id, wrong channel, cleanup on Match end), with no new property-based tests.
2. WHEN the implementation is complete, THE existing Vitest suites of `apps/web`, `apps/api` and `packages/shared`, the TypeScript type check and the production build of `apps/web` SHALL pass in one final run.
3. THE implementation SHALL document manual verification on two real devices with desktop Chrome as the primary platform: throws in both directions, both split orientations, Next and Stop during a playing animation, Reduced_Motion, and a forced Interaction_Channel failure during a Match.
4. THE implementation SHALL record Android Chrome AR interaction results as best effort, confirm that ordinary video chat works on Android Chrome, and record manual results separately from automated results.
