import { ICE_BUFFER_MAX } from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import { Matchmaker, type ForwardingView } from '../matchmaking/matchmaker';
import { decideForward, type ForwardInput, type SignalType } from './forwarding';

const MATCH_ID = 'match-id-0000000000000001';

function view(overrides: Partial<ForwardingView> = {}): ForwardingView {
  return {
    matchId: MATCH_ID,
    gen: 2,
    role: 'offerer',
    partnerId: 'bob',
    senderAway: false,
    partnerAway: false,
    iceForwarded: 0,
    ...overrides,
  };
}

function input(type: SignalType, overrides: Partial<ForwardInput> = {}, match = view()): ForwardInput {
  return {
    senderId: 'alice',
    message: { type, matchId: MATCH_ID, gen: 2 },
    senderSocketCurrent: true,
    match,
    partnerSocketOpen: true,
    ...overrides,
  };
}

describe('decideForward', () => {
  it('forwards offer and ice from the Offerer to the partner', () => {
    expect(decideForward(input('offer'))).toEqual({ forward: true, to: 'bob' });
    expect(decideForward(input('ice'))).toEqual({ forward: true, to: 'bob' });
  });

  it('forwards answer and ice from the Answerer', () => {
    const answerer = view({ role: 'answerer', partnerId: 'alice' });
    expect(decideForward(input('answer', {}, answerer))).toEqual({ forward: true, to: 'alice' });
    expect(decideForward(input('ice', {}, answerer))).toEqual({ forward: true, to: 'alice' });
  });

  it('rejects offers from the Answerer and answers from the Offerer (R8.5)', () => {
    expect(decideForward(input('answer'))).toEqual({ forward: false, reason: 'wrong-role' });
    expect(decideForward(input('offer', {}, view({ role: 'answerer' })))).toEqual({
      forward: false,
      reason: 'wrong-role',
    });
  });

  it('discards messages from a non-current socket (R5.12, R8.3)', () => {
    expect(decideForward(input('offer', { senderSocketCurrent: false }))).toEqual({
      forward: false,
      reason: 'stale-socket',
    });
  });

  it('discards messages from a Tester outside any Match', () => {
    expect(decideForward(input('ice', { match: null }))).toEqual({ forward: false, reason: 'no-match' });
  });

  it('discards a stale Match_ID (R8.2, R8.3)', () => {
    const msg = { type: 'offer' as const, matchId: 'old-match-id-000000000001', gen: 2 };
    expect(decideForward(input('offer', { message: msg }))).toEqual({ forward: false, reason: 'stale-match' });
  });

  it('discards older and not-yet-issued generations (R8.9)', () => {
    for (const gen of [1, 3]) {
      const msg = { type: 'ice' as const, matchId: MATCH_ID, gen };
      expect(decideForward(input('ice', { message: msg }))).toEqual({ forward: false, reason: 'stale-generation' });
    }
  });

  it('discards while either side is away or the partner socket is closed', () => {
    expect(decideForward(input('ice', {}, view({ senderAway: true })))).toEqual({
      forward: false,
      reason: 'sender-away',
    });
    expect(decideForward(input('ice', {}, view({ partnerAway: true })))).toEqual({
      forward: false,
      reason: 'partner-away',
    });
    expect(decideForward(input('ice', { partnerSocketOpen: false }))).toEqual({
      forward: false,
      reason: 'partner-socket-closed',
    });
  });

  it('caps forwarded ICE at ICE_BUFFER_MAX but still forwards SDP (R8.7)', () => {
    expect(decideForward(input('ice', {}, view({ iceForwarded: ICE_BUFFER_MAX - 1 })))).toEqual({
      forward: true,
      to: 'bob',
    });
    const full = view({ iceForwarded: ICE_BUFFER_MAX });
    expect(decideForward(input('ice', {}, full))).toEqual({ forward: false, reason: 'ice-cap' });
    expect(decideForward(input('offer', {}, full))).toEqual({ forward: true, to: 'bob' });
  });
});

describe('Matchmaker forwarding view', () => {
  function matched(): { mm: Matchmaker; matchId: string } {
    let now = 0;
    const mm = new Matchmaker({ clock: () => now++, random: () => 0, isBlocked: () => false });
    mm.join('alice', false);
    mm.join('bob', false);
    const matchId = mm.currentMatch('alice')?.matchId;
    if (matchId === undefined) throw new Error('expected a match');
    return { mm, matchId };
  }

  it('reports role, partner and generation of the Current_Match', () => {
    const { mm, matchId } = matched();
    expect(mm.forwardingViewOf('alice')).toEqual({
      matchId,
      gen: 1,
      role: 'offerer',
      partnerId: 'bob',
      senderAway: false,
      partnerAway: false,
      iceForwarded: 0,
    });
    expect(mm.forwardingViewOf('bob')?.role).toBe('answerer');
    expect(mm.forwardingViewOf('carol')).toBeNull();
  });

  it('counts ICE per sender across generations and ignores foreign Match_IDs', () => {
    const { mm, matchId } = matched();
    mm.recordIceForwarded('alice', matchId);
    mm.recordIceForwarded('alice', 'other-match-id-000000001');
    mm.restartIce('alice', matchId, 1);
    mm.recordIceForwarded('alice', matchId);
    expect(mm.forwardingViewOf('alice')).toMatchObject({ gen: 2, iceForwarded: 2 });
    expect(mm.forwardingViewOf('bob')?.iceForwarded).toBe(0);
  });

  it('reports partnerAway during Reconnect_Grace', () => {
    const { mm } = matched();
    mm.disconnect('bob');
    expect(mm.forwardingViewOf('alice')?.partnerAway).toBe(true);
    expect(mm.forwardingViewOf('bob')?.senderAway).toBe(true);
  });
});
