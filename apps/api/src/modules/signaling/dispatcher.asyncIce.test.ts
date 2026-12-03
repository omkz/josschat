/**
 * Dispatcher with an asynchronous ICE provider (M4.5, Cloudflare). The provider is a test double
 * whose issuance is resolved by hand, so pending states can be observed.
 */
import { serverMessage, type ClientMessage, type IceConfig } from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import type { IceCredentialProvider } from '../../infrastructure/ice/iceCredentialProvider';
import { createLogger } from '../../infrastructure/logger';
import type { SessionInfo } from '../auth/session';
import { Matchmaker } from '../matchmaking/matchmaker';
import type { SignalingConnection } from './connection';
import { createSignalingDispatcher } from './dispatcher';
import { createConnectionRegistry } from './registry';

type Sent = { type: string; matchId?: string; code?: string; iceConfig?: IceConfig; [key: string]: unknown };

const STUN = { urls: ['stun:stun.example.org:3478'] };
const TURN = { urls: ['turn:turn.example.org:3478'], username: 'u', credential: 'c' };
const FULL: IceConfig = { iceServers: [STUN, TURN] };
const STUN_ONLY: IceConfig = { iceServers: [STUN] };

function setup() {
  const pending: Array<(config: IceConfig) => void> = [];
  let issued = 0;
  const ice: IceCredentialProvider = {
    relayAvailable: true,
    issue: () => {
      issued += 1;
      return new Promise<IceConfig>((resolve) => pending.push(resolve));
    },
  };
  let n = 0;
  const matchmaker = new Matchmaker({
    clock: () => 1_700_000_000_000,
    random: () => 0,
    isBlocked: () => false,
    createMatchId: () => `match-id-${String(++n).padStart(16, '0')}`,
  });
  const logs: string[] = [];
  const registry = createConnectionRegistry({ onTesterDisconnected: (lease) => d.onTesterDisconnected(lease) });
  const d = createSignalingDispatcher({
    matchmaker,
    registry,
    ice,
    checkEligibility: () => ({ eligible: true }),
    logger: createLogger({ sink: (_l, line) => logs.push(line) }),
    now: () => 1_700_000_000_000,
    timers: { setInterval: () => 1, clearInterval: () => undefined },
  });
  const connect = (testerId: string) => {
    const sent: Sent[] = [];
    let open = true;
    const conn: SignalingConnection = {
      send: (data) => {
        const message = JSON.parse(data);
        expect(serverMessage.safeParse(message).success).toBe(true);
        sent.push(message);
      },
      close: () => {
        open = false;
      },
      isOpen: () => open,
    };
    const lease = registry.register(testerId, conn);
    const session: SessionInfo = { userId: testerId, email: `${testerId}@example.com`, expiresAt: new Date(1_700_003_600_000) };
    d.onAccepted(lease, session);
    return {
      sent,
      types: () => sent.map((m) => m.type),
      send: (message: Record<string, unknown>) => d.dispatch(lease, { v: 1, ...message } as ClientMessage),
      close: () => {
        open = false;
        registry.unregister(testerId, lease.generation);
      },
    };
  };
  return { d, matchmaker, pending, issuedCount: () => issued, logs, connect };
}

describe('dispatcher with asynchronous ICE issuance', () => {
  it('delivers matched to both peers after issuance, one issue per recipient', async () => {
    const { d, pending, issuedCount, connect } = setup();
    const alice = connect('alice');
    const bob = connect('bob');
    alice.send({ type: 'join', privacyMode: false });
    bob.send({ type: 'join', privacyMode: false });
    expect(issuedCount()).toBe(2);
    expect(alice.types()).toEqual(['searching']);
    pending.forEach((resolve) => resolve(FULL));
    await d.drained();
    expect(alice.types()).toEqual(['searching', 'matched']);
    expect(bob.types()).toEqual(['searching', 'matched']);
    expect(issuedCount()).toBe(2);
  });

  it('keeps message order: matched is delivered before a later partner-left', async () => {
    const { d, matchmaker, pending, connect } = setup();
    const alice = connect('alice');
    const bob = connect('bob');
    alice.send({ type: 'join', privacyMode: false });
    bob.send({ type: 'join', privacyMode: false });
    const matchId = matchmaker.currentMatch('alice')?.matchId as string;
    bob.send({ type: 'next', matchId });
    // The partner leaves while alice's credentials are still pending.
    expect(alice.types()).toEqual(['searching']);
    pending.forEach((resolve) => resolve(FULL));
    await d.drained();
    const types = alice.types();
    expect(types.indexOf('matched')).toBeGreaterThan(-1);
    expect(types.indexOf('matched')).toBeLessThan(types.indexOf('partner-left'));
  });

  it('never delivers to a socket that closed while issuance was pending', async () => {
    const { d, pending, connect } = setup();
    const alice = connect('alice');
    const bob = connect('bob');
    alice.send({ type: 'join', privacyMode: false });
    bob.send({ type: 'join', privacyMode: false });
    alice.close();
    pending.forEach((resolve) => resolve(FULL));
    await d.drained();
    expect(alice.types()).toEqual(['searching']);
    expect(bob.types()).toContain('matched');
  });

  it('ends a Privacy_Mode match with relay-unavailable when relay issuance fails, never matched', async () => {
    const { d, matchmaker, pending, connect, logs } = setup();
    const alice = connect('alice');
    const bob = connect('bob');
    alice.send({ type: 'join', privacyMode: true });
    bob.send({ type: 'join', privacyMode: true });
    // The Cloudflare provider resolves STUN-only on failure.
    pending.forEach((resolve) => resolve(STUN_ONLY));
    await d.drained();
    for (const peer of [alice, bob]) {
      expect(peer.types()).not.toContain('matched');
      expect(peer.sent.some((m) => m.type === 'error' && m.code === 'relay-unavailable')).toBe(true);
    }
    expect(matchmaker.currentMatch('alice')).toBeUndefined();
    expect(matchmaker.currentMatch('bob')).toBeUndefined();
    expect(matchmaker.stateOf('alice').kind).toBe('idle');
    expect(logs.some((line) => line.includes('match.relay-unavailable'))).toBe(true);
  });

  it('keeps a normal match on STUN only when relay issuance fails', async () => {
    const { d, pending, connect } = setup();
    const alice = connect('alice');
    const bob = connect('bob');
    alice.send({ type: 'join', privacyMode: false });
    bob.send({ type: 'join', privacyMode: false });
    pending.forEach((resolve) => resolve(STUN_ONLY));
    await d.drained();
    expect(alice.sent.find((m) => m.type === 'matched')?.iceConfig).toEqual(STUN_ONLY);
  });

  it('treats a rejected issuance as relay-unavailable and leaves no stuck match', async () => {
    const rejecting: IceCredentialProvider = { relayAvailable: true, issue: () => Promise.reject(new Error('secret-detail')) };
    let n = 0;
    const mm = new Matchmaker({
      clock: () => 1,
      random: () => 0,
      isBlocked: () => false,
      createMatchId: () => `match-id-${String(++n).padStart(16, '0')}`,
    });
    const out: string[] = [];
    const reg = createConnectionRegistry({ onTesterDisconnected: (lease) => disp.onTesterDisconnected(lease) });
    const disp = createSignalingDispatcher({
      matchmaker: mm,
      registry: reg,
      ice: rejecting,
      checkEligibility: () => ({ eligible: true }),
      logger: createLogger({ sink: (_l, line) => out.push(line) }),
      now: () => 1,
      timers: { setInterval: () => 1, clearInterval: () => undefined },
    });
    for (const id of ['alice', 'bob']) {
      const conn: SignalingConnection = { send: () => undefined, close: () => undefined, isOpen: () => true };
      const lease = reg.register(id, conn);
      disp.onAccepted(lease, { userId: id, email: `${id}@example.com`, expiresAt: new Date(1_000_000) });
      disp.dispatch(lease, { v: 1, type: 'join', privacyMode: false } as ClientMessage);
    }
    await disp.drained();
    expect(mm.currentMatch('alice')).toBeUndefined();
    expect(mm.stateOf('bob').kind).toBe('idle');
    expect(out.join('\n')).not.toContain('secret-detail');
  });
});
