/**
 * Matchmaker command → server message mapping (R6.2, R7.1 to R7.9, R9.4, R9.5).
 * Every produced message must pass the shared `serverMessage` schema.
 */
import { serverMessage, type IceConfig } from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import type { MatchmakerCommand } from '../matchmaking/matchmaker';
import { mapCommand, relayOnlyIceConfig, type CommandOutcome, type IceConfigIssuer } from './commands';

const MATCH_ID = 'match-id-0000000000000001';

const STUN = { urls: ['stun:stun.example.org:3478'] };
const TURN = { urls: ['turn:turn.example.org:3478', 'turns:turn.example.org:5349'], username: '1:abc', credential: 'c' };

/** Counts issues so each recipient's config can be told apart. */
function issuer(relay = true): IceConfigIssuer & { calls: boolean[] } {
  const calls: boolean[] = [];
  const issue = (privacyMode: boolean): IceConfig | null => {
    calls.push(privacyMode);
    const config: IceConfig = { iceServers: relay ? [STUN, { ...TURN, username: `${calls.length}:abc` }] : [STUN] };
    if (!privacyMode) return config;
    const only = relayOnlyIceConfig(config);
    return only.iceServers.length > 0 ? only : null;
  };
  return Object.assign(issue, { calls });
}

function sent(outcome: CommandOutcome | Promise<CommandOutcome>) {
  if (outcome instanceof Promise) throw new Error('expected a synchronous outcome');
  if (outcome.kind !== 'send') throw new Error(`expected send, got ${outcome.kind}`);
  expect(serverMessage.safeParse(outcome.message).success).toBe(true);
  return outcome;
}

const resumeFields = { matchId: MATCH_ID, gen: 2, issueIceConfig: true } as const;

describe('mapCommand', () => {
  it('maps matched with a fresh ICE_Config per recipient', () => {
    const issue = issuer();
    const a = sent(mapCommand({ type: 'matched', testerId: 'alice', matchId: MATCH_ID, gen: 1, role: 'offerer', privacyMode: false }, issue));
    const b = sent(mapCommand({ type: 'matched', testerId: 'bob', matchId: MATCH_ID, gen: 1, role: 'answerer', privacyMode: false }, issue));
    expect(a.testerId).toBe('alice');
    expect(a.message).toMatchObject({ type: 'matched', matchId: MATCH_ID, gen: 1, role: 'offerer' });
    expect(b.message).toMatchObject({ type: 'matched', role: 'answerer' });
    expect(issue.calls).toHaveLength(2);
    expect(a.message).not.toEqual(b.message);
  });

  it('maps both resumption commands with their own ICE_Config, privacyMode and renegotiate', () => {
    const issue = issuer();
    const resumed = sent(
      mapCommand({ type: 'match-resumed', testerId: 'alice', role: 'offerer', privacyMode: true, renegotiate: 'fresh', ...resumeFields }, issue),
    );
    const partner = sent(
      mapCommand({ type: 'partner-resumed', testerId: 'bob', role: 'answerer', privacyMode: false, renegotiate: 'fresh', ...resumeFields }, issue),
    );
    expect(resumed.message).toMatchObject({ type: 'match-resumed', gen: 2, role: 'offerer', privacyMode: true, renegotiate: 'fresh' });
    expect(partner.message).toMatchObject({ type: 'partner-resumed', gen: 2, renegotiate: 'fresh' });
    expect(partner.message).not.toHaveProperty('privacyMode');
    expect(issue.calls).toEqual([true, false]);
  });

  it('maps negotiation with a fresh ICE_Config per recipient, relay-only in Privacy_Mode', () => {
    const issue = issuer();
    const command = { type: 'negotiation', matchId: MATCH_ID, gen: 3, reason: 'ice-restart' } as const;
    const a = sent(mapCommand({ ...command, testerId: 'alice', privacyMode: false }, issue));
    const b = sent(mapCommand({ ...command, testerId: 'bob', privacyMode: true }, issue));
    expect(a.message).toMatchObject({ type: 'negotiation', matchId: MATCH_ID, gen: 3, reason: 'ice-restart' });
    expect(issue.calls).toEqual([false, true]);
    const relay = (b.message as { iceConfig: IceConfig }).iceConfig;
    expect(relay.iceServers.length).toBeGreaterThan(0);
    for (const server of relay.iceServers) for (const url of server.urls) expect(url).toMatch(/^turns?:/);
    expect(a.message).not.toEqual(b.message);
  });

  it('gives a Privacy_Mode recipient a relay-only ICE_Config', () => {
    const outcome = sent(
      mapCommand({ type: 'matched', testerId: 'alice', matchId: MATCH_ID, gen: 1, role: 'offerer', privacyMode: true }, issuer()),
    );
    const config = (outcome.message as { iceConfig: IceConfig }).iceConfig;
    expect(config.iceServers.length).toBeGreaterThan(0);
    for (const server of config.iceServers) for (const url of server.urls) expect(url).toMatch(/^turns?:/);
  });

  it('returns relay-unavailable instead of a message when a Privacy_Mode recipient has no relay', () => {
    for (const command of [
      { type: 'matched', testerId: 'alice', matchId: MATCH_ID, gen: 1, role: 'offerer', privacyMode: true },
      { type: 'match-resumed', testerId: 'alice', role: 'offerer', privacyMode: true, renegotiate: 'ice-restart', ...resumeFields },
      { type: 'partner-resumed', testerId: 'alice', role: 'offerer', privacyMode: true, renegotiate: 'ice-restart', ...resumeFields },
      { type: 'negotiation', testerId: 'alice', matchId: MATCH_ID, gen: 3, reason: 'ice-restart', privacyMode: true },
    ] satisfies MatchmakerCommand[]) {
      expect(mapCommand(command, issuer(false))).toEqual({
        kind: 'relay-unavailable',
        testerId: 'alice',
        matchId: MATCH_ID,
        gen: command.gen,
      });
    }
  });

  it('maps the remaining commands without an ICE_Config', () => {
    const issue = issuer();
    const cases: [MatchmakerCommand, object][] = [
      [{ type: 'searching', testerId: 'alice' }, { type: 'searching' }],
      [{ type: 'partner-reconnecting', testerId: 'alice', matchId: MATCH_ID }, { type: 'partner-reconnecting', matchId: MATCH_ID }],
      [{ type: 'partner-left', testerId: 'alice', matchId: MATCH_ID }, { type: 'partner-left', matchId: MATCH_ID }],
      [{ type: 'match-ended', testerId: 'alice', matchId: MATCH_ID, reason: 'timeout' }, { type: 'match-ended', reason: 'timeout' }],
      [{ type: 'rejected', testerId: 'alice', request: 'restart-ice', reason: 'not-offerer' }, { type: 'error', code: 'request-rejected' }],
    ];
    for (const [command, expected] of cases) {
      const outcome = sent(mapCommand(command, issue));
      expect(outcome.testerId).toBe('alice');
      expect(outcome.message).toMatchObject(expected);
    }
    expect(issue.calls).toEqual([]);
  });

  it('does not expose the reject reason to the client', () => {
    const outcome = sent(mapCommand({ type: 'rejected', testerId: 'alice', request: 'resume', reason: 'not-in-grace' }, issuer()));
    expect(JSON.stringify(outcome.message)).not.toContain('not-in-grace');
  });
});

describe('relayOnlyIceConfig', () => {
  it('keeps TURN URLs with their credentials and drops STUN', () => {
    expect(relayOnlyIceConfig({ iceServers: [STUN, TURN, { urls: ['stun:a.example.org', 'turn:b.example.org'] }] })).toEqual({
      iceServers: [TURN, { urls: ['turn:b.example.org'] }],
    });
    expect(relayOnlyIceConfig({ iceServers: [STUN] })).toEqual({ iceServers: [] });
  });
});
