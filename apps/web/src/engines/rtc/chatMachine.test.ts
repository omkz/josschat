// Unit tests for the chat state machine: sanity paths plus the transition table (task 15.3).
import { describe, expect, it } from 'vitest';
import { CONNECT_TIMEOUT_MS, PROTOCOL_VERSION, type ServerMessage } from '@josschat/shared';
import {
  CHAT_STATE_LABELS,
  CHAT_TEXT,
  SEARCH_TICK_MS,
  controlsFor,
  initialChatState,
  reportTarget,
  transition,
  type ChatControls,
  type ChatEffect,
  type ChatEvent,
  type ChatState,
} from './chatMachine';

const v = PROTOCOL_VERSION;
const MATCH = 'match_aaaaaaaaaaaaaaaa';
const OTHER = 'match_bbbbbbbbbbbbbbbb';
const ICE = { iceServers: [{ urls: ['stun:stun.example.org:3478'] }] };

function server(message: ServerMessage): ChatEvent {
  return { type: 'server', message };
}

const hello = (relayAvailable = true): ChatEvent =>
  server({ v, type: 'hello', relayAvailable, state: { kind: 'idle' } });
const matched = (matchId = MATCH, gen = 1): ChatEvent =>
  server({ v, type: 'matched', matchId, gen, role: 'offerer', iceConfig: ICE });

/** Runs events in order, collecting every effect. */
function run(events: ChatEvent[], state: ChatState = initialChatState(), now = 0) {
  const effects: ChatEffect[] = [];
  for (const event of events) {
    const result = transition(state, event, now);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

const types = (effects: readonly ChatEffect[]) => effects.map((e) => e.type);

describe('chatMachine', () => {
  it('Start sends join with Privacy_Mode, starts media and enters searching', () => {
    const ready = run([{ type: 'signaling', status: { kind: 'open' } }, hello()]).state;
    const { state, effects } = transition(ready, { type: 'start' }, 0);
    expect(state.kind).toBe('searching');
    expect(effects).toContainEqual({ type: 'send', message: { v, type: 'join', privacyMode: false } });
    expect(types(effects)).toContain('startMedia');
    expect(types(effects)).not.toContain('createPeerSession');
    expect(controlsFor(state)).toMatchObject({ start: false, stop: true, next: false, privacy: false });
  });

  it('refuses a Privacy_Mode join without relay and never queues', () => {
    const ready = run([hello(false)], initialChatState({ privacyMode: true })).state;
    const { state, effects } = transition(ready, { type: 'start' }, 0);
    expect(state.kind).toBe('idle');
    expect(state.notice?.text).toBe(CHAT_TEXT.privacyUnavailable);
    expect(effects.some((e) => e.type === 'send')).toBe(false);
  });

  it('opens a peer only on matched, binding effects to the Match_ID and generation', () => {
    const { state, effects } = run([hello(), { type: 'start' }, matched()]);
    expect(state.kind).toBe('connecting');
    expect(effects).toContainEqual(
      expect.objectContaining({ type: 'createPeerSession', matchId: MATCH, gen: 1, role: 'offerer', privacyMode: false }),
    );
    expect(effects).toContainEqual({
      type: 'scheduleTimer',
      timer: { name: 'connect-timeout', matchId: MATCH, gen: 1 },
      delayMs: CONNECT_TIMEOUT_MS,
    });
  });

  it('ignores matched while idle and stale partner-left', () => {
    const idle = run([hello()]).state;
    expect(transition(idle, matched(), 0).effects).toEqual([]);
    const connecting = run([hello(), { type: 'start' }, matched()]).state;
    const stale = transition(connecting, server({ v, type: 'partner-left', matchId: OTHER }), 0);
    expect(stale.state).toBe(connecting);
  });

  it('Your partner left closes the peer and returns to searching', () => {
    const { state, effects } = run([hello(), { type: 'start' }, matched(), server({ v, type: 'partner-left', matchId: MATCH })]);
    expect(state.kind).toBe('searching');
    expect(state.match).toBeNull();
    expect(state.notice?.text).toBe(CHAT_TEXT.partnerLeft);
    expect(types(effects)).toContain('closePeer');
  });

  it('Connect_Timeout ends the match with "Could not connect to your partner" and allows Start', () => {
    const { state, effects } = run([
      hello(),
      { type: 'start' },
      matched(),
      { type: 'timer', timer: { name: 'connect-timeout', matchId: MATCH, gen: 1 } },
    ]);
    expect(state.kind).toBe('ended');
    expect(state.notice?.text).toBe(CHAT_TEXT.connectFailed);
    expect(effects).toContainEqual({
      type: 'send',
      message: { v, type: 'connect-failed', matchId: MATCH, gen: 1, reason: 'timeout' },
    });
    expect(controlsFor(state).start).toBe(true);
  });

  it('relay failure keeps Privacy_Mode on', () => {
    const { state } = run(
      [
        hello(true),
        { type: 'start' },
        matched(),
        { type: 'peer', matchId: MATCH, gen: 1, state: { kind: 'failed', reason: 'relay-failed' } },
      ],
      initialChatState({ privacyMode: true }),
    );
    expect(state.notice?.text).toBe(CHAT_TEXT.relayFailed);
    expect(state.privacyMode).toBe(true);
  });

  it('Stop sends stop, stops media and Start again reaches searching', () => {
    const stopped = run([hello(), { type: 'start' }, matched(), { type: 'stop' }]);
    expect(stopped.state.kind).toBe('idle');
    expect(types(stopped.effects)).toContain('stopMedia');
    const again = transition(stopped.state, { type: 'start' }, 0);
    expect(again.state.kind).toBe('searching');
  });

  it('resumes a held match after a socket drop with peerAlive true', () => {
    const connected = run([
      hello(),
      { type: 'start' },
      matched(),
      { type: 'peer', matchId: MATCH, gen: 1, state: { kind: 'connected' } },
      { type: 'signaling', status: { kind: 'reconnecting', attempt: 1, delayMs: 1000, code: 1006 } },
    ]).state;
    expect(connected.kind).toBe('reconnecting');
    const { state, effects } = transition(
      connected,
      server({ v, type: 'hello', relayAvailable: true, state: { kind: 'resumable', matchId: MATCH, role: 'offerer' } }),
      0,
    );
    expect(effects).toContainEqual({ type: 'send', message: { v, type: 'resume', matchId: MATCH, peerAlive: true } });
    const resumed = transition(
      state,
      server({ v, type: 'match-resumed', matchId: MATCH, gen: 2, role: 'offerer', iceConfig: ICE, privacyMode: false, renegotiate: 'ice-restart' }),
      0,
    );
    expect(resumed.state.kind).toBe('connected');
    expect(resumed.effects).toContainEqual(expect.objectContaining({ type: 'restartPeer', matchId: MATCH, gen: 2 }));
  });

  it('after reload uses match-resumed privacyMode for the new peer', () => {
    const { state, effects } = run([
      server({ v, type: 'hello', relayAvailable: true, state: { kind: 'resumable', matchId: MATCH, role: 'answerer' } }),
      server({ v, type: 'match-resumed', matchId: MATCH, gen: 2, role: 'answerer', iceConfig: ICE, privacyMode: true, renegotiate: 'fresh' }),
    ]);
    expect(state.kind).toBe('connecting');
    expect(effects).toContainEqual({ type: 'send', message: { v, type: 'resume', matchId: MATCH, peerAlive: false } });
    expect(effects).toContainEqual(expect.objectContaining({ type: 'createPeerSession', gen: 2, privacyMode: true }));
  });

  it('block of the current partner with ended=true enters searching with confirmation', () => {
    const base = run([hello(), { type: 'start' }, matched()]).state;
    const ended = transition(base, { type: 'moderationResult', action: 'block', matchId: MATCH, ended: true }, 0);
    expect(ended.state.kind).toBe('searching');
    expect(ended.state.notice?.text).toBe(CHAT_TEXT.blocked);
    const kept = transition(base, { type: 'moderationResult', action: 'report', matchId: OTHER, ended: false }, 0);
    expect(kept.state.kind).toBe('connecting');
    expect(kept.state.match?.matchId).toBe(MATCH);
    expect(kept.state.notice?.text).toBe(CHAT_TEXT.reportSent);
  });

  it('Privacy_Mode changes only in idle', () => {
    const searching = run([hello(), { type: 'start' }]).state;
    expect(transition(searching, { type: 'setPrivacy', privacyMode: true }, 0).state.privacyMode).toBe(false);
    const idle = run([hello()]).state;
    const toggled = transition(idle, { type: 'setPrivacy', privacyMode: true }, 0);
    expect(toggled.state.privacyMode).toBe(true);
    expect(toggled.effects).toContainEqual({ type: 'persistPrivacy', privacyMode: true });
  });

  it('replaced is terminal until explicit reconnect; signed-out navigates to login', () => {
    const replaced = run([hello(), { type: 'start' }, matched(), { type: 'signaling', status: { kind: 'closed-terminal', terminal: 'replaced' } }]);
    expect(replaced.state.kind).toBe('replaced');
    expect(replaced.state.notice?.text).toBe(CHAT_TEXT.replaced);
    expect(types(replaced.effects)).toContain('closePeer');
    expect(transition(replaced.state, { type: 'start' }, 0).effects).toEqual([]);
    expect(transition(replaced.state, { type: 'reconnect' }, 0).effects).toContainEqual({ type: 'connectSocket' });

    const signedOut = run([hello(), { type: 'signaling', status: { kind: 'closed-terminal', terminal: 'signed-out' } }]);
    expect(signedOut.effects).toContainEqual({ type: 'navigate', to: '/login' });
  });

  it('updates the search elapsed time from the injected clock', () => {
    const searching = run([hello(), { type: 'start' }], initialChatState(), 1_000).state;
    const ticked = transition(searching, { type: 'timer', timer: { name: 'search-tick' } }, 4_000);
    expect(ticked.state.searchElapsedMs).toBe(3_000);
  });
});

// ---------------------------------------------------------------------------
// Transition table (task 15.3)
// ---------------------------------------------------------------------------

const ICE2 = { iceServers: [{ urls: ['turn:turn.example.org:3478'], username: 'u2', credential: 'c2' }] };

const start: ChatEvent = { type: 'start' };
const stop: ChatEvent = { type: 'stop' };
const next: ChatEvent = { type: 'next' };
const dropSocket: ChatEvent = { type: 'signaling', status: { kind: 'reconnecting', attempt: 1, delayMs: 1000, code: 1006 } };
const replacedClose: ChatEvent = { type: 'signaling', status: { kind: 'closed-terminal', terminal: 'replaced' } };
const signedOutClose: ChatEvent = { type: 'signaling', status: { kind: 'closed-terminal', terminal: 'signed-out' } };
const peer = (state: Extract<ChatEvent, { type: 'peer' }>['state'], gen = 1, matchId = MATCH): ChatEvent => ({
  type: 'peer',
  matchId,
  gen,
  state,
});
const peerConnected = (gen = 1): ChatEvent => peer({ kind: 'connected' }, gen);
const connectTimeout = (gen = 1, matchId = MATCH): ChatEvent => ({
  type: 'timer',
  timer: { name: 'connect-timeout', matchId, gen },
});
const resumable = (matchId = MATCH): ChatEvent =>
  server({ v, type: 'hello', relayAvailable: true, state: { kind: 'resumable', matchId, role: 'offerer' } });
const matchResumed = (renegotiate: 'ice-restart' | 'fresh', privacyMode = false, gen = 2): ChatEvent =>
  server({ v, type: 'match-resumed', matchId: MATCH, gen, role: 'offerer', iceConfig: ICE2, privacyMode, renegotiate });
const partnerReconnecting = (matchId = MATCH): ChatEvent => server({ v, type: 'partner-reconnecting', matchId });
const partnerResumed = (renegotiate: 'ice-restart' | 'fresh', gen = 2, matchId = MATCH): ChatEvent =>
  server({ v, type: 'partner-resumed', matchId, gen, iceConfig: ICE2, renegotiate });
const negotiation = (gen = 2, matchId = MATCH): ChatEvent =>
  server({ v, type: 'negotiation', matchId, gen, reason: 'ice-restart', iceConfig: ICE2 });
const matchEnded = (reason: Extract<ServerMessage, { type: 'match-ended' }>['reason'], matchId = MATCH): ChatEvent =>
  server({ v, type: 'match-ended', matchId, reason });
const serverError = (code: Extract<ServerMessage, { type: 'error' }>['code']): ChatEvent =>
  server({ v, type: 'error', code, message: '' });

/** Named fixtures reaching every Chat_State. */
const fixtures = {
  idle: () => run([hello()]).state,
  searching: () => run([hello(), start]).state,
  connecting: () => run([hello(), start, matched()]).state,
  connected: () => run([hello(), start, matched(), peerConnected()]).state,
  reconnecting: () => run([hello(), start, matched(), peerConnected(), dropSocket]).state,
  ended: () => run([hello(), start, matched(), connectTimeout()]).state,
  error: () => run([hello(), start, serverError('attestation-required')]).state,
  replaced: () => run([hello(), start, matched(), replacedClose]).state,
  signedOut: () => run([hello(), start, signedOutClose]).state,
};

const peerEffects = ['createPeerSession', 'rebuildPeer', 'restartPeer', 'attachMedia'] as const;
const opensPeer = (effects: readonly ChatEffect[]) => effects.some((e) => (peerEffects as readonly string[]).includes(e.type));

describe('chatMachine transition table', () => {
  describe('Chat_State kinds and controls (R13.3)', () => {
    const none: ChatControls = {
      start: false,
      next: false,
      stop: false,
      mute: false,
      camera: false,
      report: false,
      block: false,
      privacy: false,
      reconnect: false,
    };
    const table: Array<[keyof typeof fixtures, ChatState['kind'], Partial<ChatControls>]> = [
      ['idle', 'idle', { start: true, privacy: true }],
      ['searching', 'searching', { stop: true, mute: true, camera: true }],
      ['connecting', 'connecting', { next: true, stop: true, mute: true, camera: true, report: true, block: true }],
      ['connected', 'connected', { next: true, stop: true, mute: true, camera: true, report: true, block: true }],
      // Socket down: Next needs the server; Stop still ends locally.
      ['reconnecting', 'reconnecting', { stop: true, mute: true, camera: true, report: true, block: true }],
      // Report window of the Match that just ended stays open (R12.9).
      ['ended', 'ended', { start: true, stop: true, report: true, block: true }],
      ['error', 'error', { start: true, stop: true }],
      ['replaced', 'replaced', { reconnect: true }],
      ['signedOut', 'idle', {}],
    ];

    it.each(table)('%s → kind %s with only the applicable controls enabled', (name, kind, enabled) => {
      const state = fixtures[name]();
      expect(state.kind).toBe(kind);
      expect(controlsFor(state)).toEqual({ ...none, ...enabled });
    });

    it('announces every Chat_State change with its label, errors assertively', () => {
      const searching = transition(fixtures.idle(), start, 0);
      expect(searching.effects).toContainEqual({ type: 'announce', text: CHAT_STATE_LABELS.searching, politeness: 'polite' });
      const failed = transition(fixtures.connecting(), connectTimeout(), 0);
      expect(failed.effects).toContainEqual({ type: 'announce', text: CHAT_TEXT.connectFailed, politeness: 'assertive' });
    });

    it('shows reconnecting while the partner is away or the peer is interrupted', () => {
      expect(transition(fixtures.connected(), partnerReconnecting(), 0).state.kind).toBe('reconnecting');
      expect(transition(fixtures.connected(), peer({ kind: 'interrupted' }), 0).state.kind).toBe('reconnecting');
    });
  });

  describe('user intents', () => {
    it('Start before hello begins the search and sends join once the server is ready', () => {
      const early = run([{ type: 'signaling', status: { kind: 'connecting', attempt: 0 } }, start]);
      expect(early.state.kind).toBe('searching');
      expect(types(early.effects)).toContain('startMedia');
      expect(types(early.effects)).not.toContain('send');
      const ready = transition(early.state, hello(), 0);
      expect(ready.effects).toEqual([{ type: 'send', message: { v, type: 'join', privacyMode: false } }]);
    });

    it('ignores Start outside idle, ended and error', () => {
      for (const name of ['searching', 'connecting', 'connected', 'reconnecting'] as const) {
        const state = fixtures[name]();
        expect(transition(state, start, 0).state).toBe(state);
      }
    });

    it('Next sends next, releases the Match and searches again without a new peer', () => {
      const { state, effects } = transition(fixtures.connected(), next, 0);
      expect(state.kind).toBe('searching');
      expect(state.match).toBeNull();
      expect(state.lastMatchId).toBe(MATCH);
      expect(effects).toContainEqual({ type: 'send', message: { v, type: 'next', matchId: MATCH } });
      expect(effects).toContainEqual({ type: 'detachMedia', matchId: MATCH });
      expect(effects).toContainEqual({ type: 'closePeer', matchId: MATCH, gen: 1 });
      expect(effects).toContainEqual({ type: 'setRouterCurrent', target: null });
      expect(effects).toContainEqual({ type: 'cancelTimer', name: 'connect-timeout' });
      expect(effects).toContainEqual({ type: 'scheduleTimer', timer: { name: 'search-tick' }, delayMs: SEARCH_TICK_MS });
      // Media keeps running for the next Match.
      expect(types(effects)).not.toContain('stopMedia');
      expect(opensPeer(effects)).toBe(false);
      // The server's match-ended for the old Match is stale now.
      expect(transition(state, matchEnded('next'), 0).state).toBe(state);
    });

    it('Stop while searching sends stop, stops media and cancels the search tick (R14.2)', () => {
      const { state, effects } = transition(fixtures.searching(), stop, 0);
      expect(state.kind).toBe('idle');
      expect(state.mediaActive).toBe(false);
      expect(effects).toContainEqual({ type: 'send', message: { v, type: 'stop' } });
      expect(effects).toContainEqual({ type: 'cancelTimer', name: 'search-tick' });
      expect(types(effects)).toContain('stopMedia');
    });

    it('Stop while the socket reconnects ends locally and stops the held Match after hello', () => {
      const stopped = transition(fixtures.reconnecting(), stop, 0);
      expect(stopped.state.kind).toBe('reconnecting');
      expect(stopped.state.phase).toBe('idle');
      expect(types(stopped.effects)).not.toContain('send');
      expect(types(stopped.effects)).toContain('closePeer');
      const back = transition(stopped.state, resumable(), 0);
      expect(back.state.kind).toBe('idle');
      expect(back.effects).toContainEqual({ type: 'send', message: { v, type: 'stop' } });
      expect(back.effects.filter((e) => e.type === 'send')).toHaveLength(1);
    });

    it('Start after Stop sends a new join and reaches searching without reload (R14.6)', () => {
      const stopped = run([hello(), start, matched(), peerConnected(), stop]).state;
      const { state, effects } = transition(stopped, start, 0);
      expect(state.kind).toBe('searching');
      expect(state.notice).toBeNull();
      expect(effects).toContainEqual({ type: 'startMedia' });
      expect(effects).toContainEqual({ type: 'send', message: { v, type: 'join', privacyMode: false } });
    });

    it('Start from ended or error returns to searching', () => {
      expect(transition(fixtures.ended(), start, 0).state.kind).toBe('searching');
      expect(transition(fixtures.error(), start, 0).state.kind).toBe('searching');
    });
  });

  describe('no peer without a Match (R13.2)', () => {
    it('never opens a peer for any sequence that lacks a matched message', () => {
      const { state, effects } = run([
        { type: 'signaling', status: { kind: 'connecting', attempt: 0 } },
        { type: 'signaling', status: { kind: 'open' } },
        hello(),
        start,
        server({ v, type: 'searching' }),
        partnerReconnecting(),
        partnerResumed('fresh'),
        negotiation(),
        matchResumed('fresh'),
        server({ v, type: 'partner-left', matchId: MATCH }),
        peerConnected(),
        connectTimeout(),
        dropSocket,
        hello(),
        stop,
        start,
        stop,
      ]);
      expect(state.kind).toBe('idle');
      expect(state.match).toBeNull();
      expect(opensPeer(effects)).toBe(false);
    });

    it('ignores matched outside searching (after Stop)', () => {
      const stopped = transition(fixtures.searching(), stop, 0).state;
      expect(transition(stopped, matched(), 0).state).toBe(stopped);
    });
  });

  describe('stale Match_ID and generation', () => {
    it.each<[string, ChatEvent]>([
      ['peer event of another Match', peer({ kind: 'connected' }, 1, OTHER)],
      ['connect-timeout of another Match', connectTimeout(1, OTHER)],
      ['connect-timeout of an older generation', connectTimeout(0)],
      ['negotiation of another Match', negotiation(2, OTHER)],
      ['negotiation with the current generation', negotiation(1)],
      ['partner-resumed with an older generation', partnerResumed('fresh', 1)],
      ['partner-reconnecting of another Match', partnerReconnecting(OTHER)],
      ['match-ended of another Match', matchEnded('stop', OTHER)],
      ['match-resumed without a pending resume', matchResumed('fresh')],
      ['a second matched', matched(OTHER, 1)],
    ])('ignores %s', (_name, event) => {
      const state = fixtures.connecting();
      const result = transition(state, event, 0);
      expect(result.state).toBe(state);
      expect(result.effects).toEqual([]);
    });

    it('ignores events of the old peer session after a rebuild', () => {
      const rebuilt = run([partnerReconnecting(), partnerResumed('fresh', 2)], fixtures.connected()).state;
      expect(rebuilt.match?.peerGen).toBe(2);
      const stale = transition(rebuilt, peer({ kind: 'failed', reason: 'ice-failed' }, 1), 0);
      expect(stale.state).toBe(rebuilt);
    });

    it('ignores Connect_Timeout once connected', () => {
      const connected = fixtures.connected();
      expect(transition(connected, connectTimeout(), 0).state).toBe(connected);
    });
  });

  describe('Privacy_Mode (R9.4, R9.5, R9.6, R9.8)', () => {
    it.each(['searching', 'connecting', 'connected', 'reconnecting', 'ended', 'error', 'replaced'] as const)(
      'cannot change in %s',
      (name) => {
        const state = fixtures[name]();
        const result = transition(state, { type: 'setPrivacy', privacyMode: true }, 0);
        expect(result.state).toBe(state);
        expect(result.effects).toEqual([]);
      },
    );

    it('clears the refusal notice when turned off in idle', () => {
      const refused = run([hello(false), start], initialChatState({ privacyMode: true })).state;
      const { state } = transition(refused, { type: 'setPrivacy', privacyMode: false }, 0);
      expect(state.privacyMode).toBe(false);
      expect(state.notice).toBeNull();
    });

    it('refuses a Start made before hello once hello reports no relay', () => {
      const early = run([start], initialChatState({ privacyMode: true }));
      const { state, effects } = transition(early.state, hello(false), 0);
      expect(state.kind).toBe('idle');
      expect(state.notice?.text).toBe(CHAT_TEXT.privacyUnavailable);
      expect(state.mediaActive).toBe(false);
      expect(types(effects)).toContain('stopMedia');
      expect(types(effects)).not.toContain('send');
    });

    it('refuses when the server answers relay-unavailable to the join', () => {
      const searching = run([hello(true), start], initialChatState({ privacyMode: true })).state;
      const { state } = transition(searching, serverError('relay-unavailable'), 0);
      expect(state.kind).toBe('idle');
      expect(state.relayAvailable).toBe(false);
      expect(state.notice?.text).toBe(CHAT_TEXT.privacyUnavailable);
    });

    it('sends join with privacyMode true and passes it to the peer', () => {
      const { effects } = run([hello(true), start, matched()], initialChatState({ privacyMode: true }));
      expect(effects).toContainEqual({ type: 'send', message: { v, type: 'join', privacyMode: true } });
      expect(effects).toContainEqual(expect.objectContaining({ type: 'createPeerSession', privacyMode: true }));
    });

    it('keeps relay-only for a held Match rebuilt after resume', () => {
      const held = run(
        [hello(true), start, matched(), peerConnected(), dropSocket, resumable()],
        initialChatState({ privacyMode: true }),
      ).state;
      const { effects } = transition(held, matchResumed('fresh', true), 0);
      expect(effects).toContainEqual({
        type: 'rebuildPeer',
        matchId: MATCH,
        gen: 2,
        role: 'offerer',
        iceConfig: ICE2,
        privacyMode: true,
      });
    });

    it('relay failure after Connect_Timeout or match-ended shows the relay message', () => {
      const privacy = run([hello(true), start, matched()], initialChatState({ privacyMode: true })).state;
      expect(transition(privacy, connectTimeout(), 0).state.notice?.text).toBe(CHAT_TEXT.relayFailed);
      expect(transition(privacy, matchEnded('connect-failed'), 0).state.notice?.text).toBe(CHAT_TEXT.relayFailed);
    });

    it('a negotiation error under Privacy_Mode reports relay-failed to the server', () => {
      const privacy = run([hello(true), start, matched()], initialChatState({ privacyMode: true })).state;
      const { state, effects } = transition(privacy, peer({ kind: 'failed', reason: 'negotiation-error' }), 0);
      expect(state.kind).toBe('ended');
      expect(effects).toContainEqual({
        type: 'send',
        message: { v, type: 'connect-failed', matchId: MATCH, gen: 1, reason: 'relay-failed' },
      });
    });
  });

  describe('connection failures (R7.8)', () => {
    it.each(['timeout', 'connect-failed'] as const)('match-ended %s shows the connect failure with Start', (reason) => {
      const { state, effects } = transition(fixtures.connecting(), matchEnded(reason), 0);
      expect(state.kind).toBe('ended');
      expect(state.notice?.text).toBe(CHAT_TEXT.connectFailed);
      expect(state.mediaActive).toBe(false);
      expect(types(effects)).toEqual(expect.arrayContaining(['closePeer', 'stopMedia']));
      expect(controlsFor(state).start).toBe(true);
    });

    it('an ICE failure ends the Match without a second connect-failed', () => {
      const { state, effects } = transition(fixtures.connected(), peer({ kind: 'failed', reason: 'ice-failed' }), 0);
      expect(state.notice?.text).toBe(CHAT_TEXT.connectFailed);
      expect(types(effects)).not.toContain('send');
    });
  });

  describe('server-ended Matches', () => {
    it('partner-left keeps media running and searches with the notice', () => {
      const { state, effects } = transition(fixtures.connected(), server({ v, type: 'partner-left', matchId: MATCH }), 0);
      expect(state.kind).toBe('searching');
      expect(state.mediaActive).toBe(true);
      expect(types(effects)).not.toContain('stopMedia');
      expect(types(effects)).not.toContain('send');
      expect(effects).toContainEqual({ type: 'announce', text: CHAT_TEXT.partnerLeft, politeness: 'polite' });
    });

    it('match-ended stop returns to idle; disconnect shows connection lost; blocked searches', () => {
      expect(transition(fixtures.connected(), matchEnded('stop'), 0).state.kind).toBe('idle');
      const lost = transition(fixtures.connected(), matchEnded('disconnect'), 0).state;
      expect(lost.kind).toBe('idle');
      expect(lost.notice?.text).toBe(CHAT_TEXT.connectionLost);
      expect(transition(fixtures.connected(), matchEnded('blocked'), 0).state.kind).toBe('searching');
    });

    it('a hello without the held Match ends it locally', () => {
      const { state, effects } = transition(fixtures.reconnecting(), hello(), 0);
      expect(state.kind).toBe('idle');
      expect(state.notice?.text).toBe(CHAT_TEXT.connectionLost);
      expect(types(effects)).toContain('closePeer');
    });

    it('a rejected resume ends the Match', () => {
      const resuming = transition(fixtures.reconnecting(), resumable(), 0).state;
      const { state } = transition(resuming, serverError('request-rejected'), 0);
      expect(state.kind).toBe('idle');
      expect(state.notice?.text).toBe(CHAT_TEXT.connectionLost);
    });

    it('attestation-required and not-eligible enter error and stop media', () => {
      const attest = transition(fixtures.searching(), serverError('attestation-required'), 0);
      expect(attest.state.notice?.text).toBe(CHAT_TEXT.attestationRequired);
      expect(types(attest.effects)).toContain('stopMedia');
      expect(transition(fixtures.searching(), serverError('not-eligible'), 0).state.notice?.text).toBe(CHAT_TEXT.notEligible);
    });
  });

  describe('report and block outcomes (R12.7, R12.9, R12.11)', () => {
    it('ended=true closes the current peer and searches with the confirmation', () => {
      const { state, effects } = transition(
        fixtures.connected(),
        { type: 'moderationResult', action: 'report', matchId: MATCH, ended: true },
        0,
      );
      expect(state.kind).toBe('searching');
      expect(state.notice?.text).toBe(CHAT_TEXT.reportSent);
      expect(types(effects)).toContain('closePeer');
      expect(opensPeer(effects)).toBe(false);
    });

    it('ended=false keeps the Current_Match and its peer', () => {
      const connected = fixtures.connected();
      const { state, effects } = transition(
        connected,
        { type: 'moderationResult', action: 'block', matchId: OTHER, ended: false },
        0,
      );
      expect(state.kind).toBe('connected');
      expect(state.match).toBe(connected.match);
      expect(state.notice?.text).toBe(CHAT_TEXT.blocked);
      expect(types(effects)).toEqual(['announce']);
    });

    it('ended=true without a local Match only confirms (Match already left)', () => {
      const afterNext = transition(fixtures.connected(), next, 0).state;
      const searching = transition(afterNext, { type: 'moderationResult', action: 'block', matchId: MATCH, ended: true }, 0);
      expect(searching.state.kind).toBe('searching');
      expect(searching.state.notice?.text).toBe(CHAT_TEXT.blocked);
      expect(types(searching.effects)).toEqual(['announce']);

      // A Stop raced the request: no search starts without a join.
      const stopped = transition(fixtures.connected(), stop, 0).state;
      const idle = transition(stopped, { type: 'moderationResult', action: 'block', matchId: MATCH, ended: true }, 0);
      expect(idle.state.kind).toBe('idle');
      expect(idle.state.mediaActive).toBe(false);
      expect(types(idle.effects)).toEqual(['announce']);
    });

    it('targets the last Match after it ended and reports failures', () => {
      expect(reportTarget(fixtures.ended())).toBe(MATCH);
      const failed = transition(fixtures.ended(), { type: 'moderationFailed', action: 'report' }, 0);
      expect(failed.state.notice?.text).toBe(CHAT_TEXT.reportFailed);
      expect(failed.state.kind).toBe('ended');
    });
  });

  describe('partner reconnect and renegotiation (R7.4, R7.5, R7.9)', () => {
    it('partner-reconnecting shows reconnecting, cancels Connect_Timeout and ignores duplicates', () => {
      const { state, effects } = transition(fixtures.connecting(), partnerReconnecting(), 0);
      expect(state.kind).toBe('reconnecting');
      expect(state.notice?.text).toBe(CHAT_TEXT.partnerReconnecting);
      expect(effects).toContainEqual({ type: 'cancelTimer', name: 'connect-timeout' });
      expect(types(effects)).not.toContain('closePeer');
      expect(transition(state, partnerReconnecting(), 0).state).toBe(state);
    });

    it('partner-resumed ice-restart keeps the peer and restarts with the fresh ICE_Config', () => {
      const away = transition(fixtures.connected(), partnerReconnecting(), 0).state;
      const { state, effects } = transition(away, partnerResumed('ice-restart'), 0);
      expect(state.kind).toBe('connected');
      expect(state.notice).toBeNull();
      expect(state.match?.gen).toBe(2);
      expect(effects).toContainEqual({ type: 'setRouterCurrent', target: { matchId: MATCH, gen: 2 } });
      expect(effects).toContainEqual({ type: 'restartPeer', matchId: MATCH, gen: 2, iceConfig: ICE2, reason: 'resume' });
      expect(types(effects)).not.toContain('rebuildPeer');
      expect(types(effects)).not.toContain('closePeer');
    });

    it('partner-resumed fresh rebuilds the peer, reattaches media and restarts Connect_Timeout', () => {
      const away = transition(fixtures.connected(), partnerReconnecting(), 0).state;
      const { state, effects } = transition(away, partnerResumed('fresh'), 0);
      expect(state.kind).toBe('connecting');
      expect(state.match).toMatchObject({ gen: 2, peerGen: 2, peer: 'connecting', partnerAway: false });
      expect(effects).toContainEqual({
        type: 'rebuildPeer',
        matchId: MATCH,
        gen: 2,
        role: 'offerer',
        iceConfig: ICE2,
        privacyMode: false,
      });
      expect(effects).toContainEqual({ type: 'attachMedia', matchId: MATCH, gen: 2 });
      expect(effects).toContainEqual({
        type: 'scheduleTimer',
        timer: { name: 'connect-timeout', matchId: MATCH, gen: 2 },
        delayMs: CONNECT_TIMEOUT_MS,
      });
    });

    it('match-resumed with a stale generation is ignored', () => {
      const resuming = transition(fixtures.reconnecting(), resumable(), 0).state;
      expect(transition(resuming, matchResumed('ice-restart', false, 1), 0).state).toBe(resuming);
    });

    it('negotiation restarts the peer with the fresh ICE_Config and new generation', () => {
      const { state, effects } = transition(fixtures.connected(), negotiation(2), 0);
      expect(state.match?.gen).toBe(2);
      expect(effects).toContainEqual({ type: 'setRouterCurrent', target: { matchId: MATCH, gen: 2 } });
      expect(effects).toContainEqual({ type: 'restartPeer', matchId: MATCH, gen: 2, iceConfig: ICE2, reason: 'ice-restart' });
      expect(effects).toContainEqual({ type: 'cancelTimer', name: 'connect-timeout' });
      expect(types(effects)).not.toContain('rebuildPeer');
    });

    it('negotiation before connected rearms Connect_Timeout for the new generation', () => {
      const { state, effects } = transition(fixtures.connecting(), negotiation(3), 0);
      expect(effects).toContainEqual({
        type: 'scheduleTimer',
        timer: { name: 'connect-timeout', matchId: MATCH, gen: 3 },
        delayMs: CONNECT_TIMEOUT_MS,
      });
      // The earlier generation's timer no longer fails the Match.
      expect(transition(state, connectTimeout(1), 0).state).toBe(state);
      expect(transition(state, connectTimeout(3), 0).state.kind).toBe('ended');
    });
  });

  describe('terminal closes (R5.11, R3.11)', () => {
    it('replaced while searching stops media and the search tick', () => {
      const { state, effects } = transition(fixtures.searching(), replacedClose, 0);
      expect(state.kind).toBe('replaced');
      expect(state.socket).toBe('closed');
      expect(types(effects)).toEqual(expect.arrayContaining(['cancelTimer', 'stopMedia']));
    });

    it.each(['replaced', 'signedOut'] as const)('%s ignores server messages, socket status and intents', (name) => {
      const state = fixtures[name]();
      for (const event of [
        hello(),
        matched(),
        dropSocket,
        { type: 'signaling', status: { kind: 'connecting', attempt: 1 } } as ChatEvent,
        start,
        next,
        stop,
        { type: 'setPrivacy', privacyMode: true } as ChatEvent,
        { type: 'moderationResult', action: 'report', matchId: MATCH, ended: true } as ChatEvent,
      ]) {
        const result = transition(state, event, 0);
        expect(result.state).toBe(state);
        expect(result.effects).toEqual([]);
      }
    });

    it('replaced reconnects only on explicit action and then reaches searching', () => {
      const replaced = fixtures.replaced();
      const reconnect = transition(replaced, { type: 'reconnect' }, 0);
      expect(reconnect.state.kind).toBe('idle');
      expect(reconnect.state.notice).toBeNull();
      expect(reconnect.effects).toContainEqual({ type: 'connectSocket' });
      const { state, effects } = run(
        [{ type: 'signaling', status: { kind: 'connecting', attempt: 0 } }, { type: 'signaling', status: { kind: 'open' } }, hello(), start],
        reconnect.state,
      );
      expect(state.kind).toBe('searching');
      expect(effects).toContainEqual({ type: 'send', message: { v, type: 'join', privacyMode: false } });
    });

    it('signed-out cannot reconnect from the chat view', () => {
      const signedOut = fixtures.signedOut();
      expect(signedOut.notice?.text).toBe(CHAT_TEXT.signedOut);
      expect(transition(signedOut, { type: 'reconnect' }, 0).effects).toEqual([]);
    });
  });
});
