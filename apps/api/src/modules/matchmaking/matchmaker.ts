import { randomBytes } from 'node:crypto';
import {
  CONNECT_TIMEOUT_MS,
  ICE_RESTART_GRACE_MS,
  INITIAL_NEGOTIATION_GENERATION,
  MAX_NEGOTIATION_GENERATION,
  RECONNECT_GRACE_MS,
  REMATCH_COOLDOWN_MS,
  REPORT_WINDOW_MS,
  type MatchEndedReason,
  type Renegotiate,
  type Role,
} from '@josschat/shared';
import { pairKey } from './pairKey';

// Pure, single-instance Matchmaker core (design.md "Matchmaker state machine").
// No I/O and no timers: time comes from the injected clock, randomness from the
// injected random source, blocks from the injected `isBlocked` predicate. Every
// effect is returned as a command for the signaling layer to execute.
//
// Eligibility (R6.5) is checked by the caller before `join`; the Matchmaker only
// receives Eligible_Testers of the tester cohort. Tester_Queue is the only queue.

/** One Tester waiting in the Tester_Queue. */
export interface QueueEntry {
  readonly testerId: string;
  readonly privacyMode: boolean;
  readonly enqueuedAt: number;
}

/** An active Match. Mutable only inside the Matchmaker; callers get read-only views. */
export interface Match {
  readonly matchId: string;
  /** Lexicographically smaller testerId of the pair. */
  readonly a: string;
  /** Lexicographically larger testerId of the pair. */
  readonly b: string;
  /** Deterministic Offerer: always `a` (R6.2). */
  readonly offerer: string;
  /** Join-time Privacy_Mode of each Tester, kept for requeue and resume (R9.4). */
  readonly privacyMode: Readonly<Record<string, boolean>>;
  /**
   * Server-owned Negotiation_Generation; only `resume` and `restartIce` increment it,
   * never above MAX_NEGOTIATION_GENERATION.
   */
  gen: number;
  /** Generation at which the last ICE restart was accepted, or null (one per generation). */
  restartedAtGen: number | null;
  readonly createdAt: number;
  /** Time the Peer_Connection was reported connected at the current generation, or null. */
  connectedAt: number | null;
  /**
   * Time by which `peerConnected` must arrive for the current generation, or null once
   * connected: CONNECT_TIMEOUT_MS after creation or resume, ICE_RESTART_GRACE_MS after
   * an accepted ICE restart. Not enforced while a Reconnect_Grace runs (R7.8, R7.9).
   */
  connectDeadline: number | null;
  /** End of the Reconnect_Grace while a Tester's socket is closed, or null (R7.4). */
  graceUntil: number | null;
  /** Testers of this Match whose Signaling_Socket is closed (in Reconnect_Grace). */
  readonly away: Set<string>;
  /**
   * ICE candidates forwarded per sender in this Match, counted across generations
   * (ICE_BUFFER_MAX cap, R8.7). Never reset on a generation change.
   */
  iceForwarded: Record<string, number>;
}

/** What the forwarding guard needs to know about a Tester's Current_Match (R8.2, R8.7). */
export interface ForwardingView {
  readonly matchId: string;
  /** Current Negotiation_Generation of the Match. */
  readonly gen: number;
  readonly role: Role;
  readonly partnerId: string;
  /** True while the sender's own socket is in Reconnect_Grace (not yet resumed). */
  readonly senderAway: boolean;
  /** True while the partner's socket is in Reconnect_Grace. */
  readonly partnerAway: boolean;
  /** ICE candidates already forwarded from the sender in this Match. */
  readonly iceForwarded: number;
}

/** Shared fields of the two resumption commands (R7.5, R9.4). */
interface ResumeFields {
  readonly testerId: string;
  readonly matchId: string;
  readonly gen: number;
  readonly role: Role;
  /** Join-time Privacy_Mode of `testerId`, so relay-only stays enforced after resume. */
  readonly privacyMode: boolean;
  readonly renegotiate: Renegotiate;
  /**
   * Always true: the signaling layer must issue a fresh ICE_Config for `testerId` and
   * attach it to this message. Both resumption messages carry one, so both peers get
   * new TURN credentials.
   */
  readonly issueIceConfig: true;
}

/** Why a `resume` or `restartIce` request was refused without ending anything. */
export type RejectReason =
  /** Match_ID or generation is not the Tester's current one. */
  | 'stale'
  /** `resume` from a Tester whose socket is not in Reconnect_Grace. */
  | 'not-in-grace'
  /** `restartIce` from the Answerer (R7.9, R8.5). */
  | 'not-offerer'
  /** A second `restartIce` for the same generation. */
  | 'already-restarted'
  /** `restartIce` while the partner's socket is in Reconnect_Grace. */
  | 'partner-away';

/** Effects for the signaling layer. Each command addresses exactly one Tester. */
export type MatchmakerCommand =
  | { readonly type: 'searching'; readonly testerId: string }
  | {
      readonly type: 'matched';
      readonly testerId: string;
      readonly matchId: string;
      readonly gen: number;
      readonly role: Role;
      readonly privacyMode: boolean;
    }
  | { readonly type: 'partner-left'; readonly testerId: string; readonly matchId: string }
  | {
      readonly type: 'match-ended';
      readonly testerId: string;
      readonly matchId: string;
      readonly reason: MatchEndedReason;
    }
  /** The partner's socket closed; the Match is kept for the Reconnect_Grace (R7.4). */
  | { readonly type: 'partner-reconnecting'; readonly testerId: string; readonly matchId: string }
  /** To the returning Tester after an accepted `resume` (R7.5). */
  | ({ readonly type: 'match-resumed' } & ResumeFields)
  /** To the waiting partner after an accepted `resume` (R7.5). */
  | ({ readonly type: 'partner-resumed' } & ResumeFields)
  /**
   * To both Testers after an accepted `restartIce` (R7.9). `privacyMode` is the
   * recipient's, so the signaling layer issues a fresh ICE_Config (relay-only in
   * Privacy_Mode) and an ICE restart never reuses expired TURN credentials.
   */
  | {
      readonly type: 'negotiation';
      readonly testerId: string;
      readonly matchId: string;
      readonly gen: number;
      readonly reason: 'ice-restart';
      readonly privacyMode: boolean;
    }
  /** A refused request; the signaling layer answers with a typed `error`. No state changed. */
  | {
      readonly type: 'rejected';
      readonly testerId: string;
      readonly request: 'resume' | 'restart-ice';
      readonly reason: RejectReason;
    };

/** Where a Tester currently is. A Tester is in at most one place (R6.4). */
export type TesterState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'searching'; readonly entry: QueueEntry }
  | { readonly kind: 'matched'; readonly match: Readonly<Match> };

export interface MatchmakerDeps {
  /** Current time in milliseconds. */
  readonly clock: () => number;
  /** Uniform random number in [0, 1). */
  readonly random: () => number;
  /** True when a Block exists for the canonical pair key (either direction). */
  readonly isBlocked: (pairKey: string) => boolean;
  /** Unguessable Match_ID source. Defaults to 24 random bytes as base64url (32 chars). */
  readonly createMatchId?: () => string;
}

/** 24 random bytes → 32 base64url characters, within matchIdSchema's 16 to 64 bound. */
export function createRandomMatchId(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * One Match_History entry of a Tester (R12.4, R12.10). `endedAt` is null while the
 * Match is the Tester's Current_Match.
 */
export interface HistoryEntry {
  readonly matchId: string;
  readonly partnerId: string;
  endedAt: number | null;
}

/** Report/block target resolved from a Match_ID in the requester's Match_History. */
export interface ReportTarget {
  /** The other Tester of the named Match (R12.10). */
  readonly partnerId: string;
  /**
   * True when `partnerId` is the partner of the requester's Current_Match, whether
   * `matchId` names that Match or an earlier one with the same partner (R12.9, R12.11).
   */
  readonly isCurrent: boolean;
}

/**
 * Pairing priority of two queued Testers. Lower tiers are preferred; `null` means
 * the pair must not be matched now.
 * - `null`: blocked (always, R6.3) or under an active Rematch_Cooldown (R6.10).
 * - `0`: any other compatible pair.
 * - `1`: a pair whose Rematch_Cooldown has expired while both still wait; matched
 *   only when no tier-0 pair exists (R6.11, R6.12).
 */
type PairTier = 0 | 1 | null;

/** A Rematch_Cooldown of the pair (a, b), started by Next (R6.10). */
interface Cooldown {
  readonly a: string;
  readonly b: string;
  readonly expiresAt: number;
}

export class Matchmaker {
  private readonly clock: () => number;
  private readonly random: () => number;
  private readonly isBlocked: (pairKey: string) => boolean;
  private readonly createMatchId: () => string;

  /** Tester_Queue in join order. */
  private readonly queue = new Map<string, QueueEntry>();
  /** Active matches by Match_ID. */
  private readonly matches = new Map<string, Match>();
  /** Current_Match of each matched Tester. */
  private readonly matchByTester = new Map<string, Match>();
  /**
   * Rematch_Cooldown expiry by pair key (R6.10). An entry stays after expiry while
   * both Testers still wait in the queue, so the pair keeps the lower tier-1 priority
   * (R6.12); otherwise expired entries are pruned.
   */
  private readonly cooldowns = new Map<string, Cooldown>();
  /** Match_History per Tester: the Current_Match and Matches ended within REPORT_WINDOW_MS. */
  private readonly history = new Map<string, HistoryEntry[]>();

  constructor(deps: MatchmakerDeps) {
    this.clock = deps.clock;
    this.random = deps.random;
    this.isBlocked = deps.isBlocked;
    this.createMatchId = deps.createMatchId ?? createRandomMatchId;
  }

  // ---------------------------------------------------------------- queries

  stateOf(testerId: string): TesterState {
    const match = this.matchByTester.get(testerId);
    if (match) return { kind: 'matched', match };
    const entry = this.queue.get(testerId);
    if (entry) return { kind: 'searching', entry };
    return { kind: 'idle' };
  }

  currentMatch(testerId: string): Readonly<Match> | undefined {
    return this.matchByTester.get(testerId);
  }

  /**
   * The Match the Tester may resume, for `hello.state = resumable`: set while the
   * Tester's socket is in an unexpired Reconnect_Grace of its Current_Match.
   */
  resumableMatch(testerId: string, now: number = this.clock()): { matchId: string; role: Role } | null {
    const match = this.matchByTester.get(testerId);
    if (!match || !match.away.has(testerId) || match.graceUntil === null || now >= match.graceUntil) {
      return null;
    }
    return { matchId: match.matchId, role: roleOf(match, testerId) };
  }

  /** Read-only snapshot of the Tester's Current_Match for the forwarding guard, or null. */
  forwardingViewOf(testerId: string): ForwardingView | null {
    const match = this.matchByTester.get(testerId);
    if (!match) return null;
    const partnerId = partnerOf(match, testerId);
    return {
      matchId: match.matchId,
      gen: match.gen,
      role: roleOf(match, testerId),
      partnerId,
      senderAway: match.away.has(testerId),
      partnerAway: match.away.has(partnerId),
      iceForwarded: match.iceForwarded[testerId] ?? 0,
    };
  }

  queuedTesters(): readonly QueueEntry[] {
    return [...this.queue.values()];
  }

  activeMatches(): readonly Readonly<Match>[] {
    return [...this.matches.values()];
  }

  /** True while the pair's Rematch_Cooldown is active at `now` (R6.10). */
  isInCooldown(x: string, y: string, now: number = this.clock()): boolean {
    const cooldown = this.cooldowns.get(pairKey(x, y));
    return cooldown !== undefined && now < cooldown.expiresAt;
  }

  /**
   * Earliest time at which `tick` can change state, or null when nothing is pending:
   * the earliest active Rematch_Cooldown expiry, Reconnect_Grace end or connect
   * deadline. A deadline already due is returned as `now`. The signaling layer may
   * schedule one timer for it or call `tick` on a fixed interval.
   */
  nextWakeAt(now: number = this.clock()): number | null {
    let earliest: number | null = null;
    const consider = (at: number): void => {
      const t = Math.max(at, now);
      if (earliest === null || t < earliest) earliest = t;
    };
    for (const { expiresAt } of this.cooldowns.values()) {
      if (expiresAt > now) consider(expiresAt);
    }
    for (const match of this.matches.values()) {
      if (match.graceUntil !== null) consider(match.graceUntil);
      else if (match.connectDeadline !== null) consider(match.connectDeadline);
    }
    return earliest;
  }

  /** The Tester's Match_History within REPORT_WINDOW_MS of `now`, oldest first. */
  historyOf(testerId: string, now: number = this.clock()): readonly Readonly<HistoryEntry>[] {
    this.pruneHistoryOf(testerId, now);
    return [...(this.history.get(testerId) ?? [])];
  }

  /**
   * Resolves a report/block target from a Match_ID (R12.4, R12.10). Returns null when
   * the Match_ID is neither the Tester's Current_Match nor a Match of the Tester that
   * ended within REPORT_WINDOW_MS; the caller then rejects and stores nothing.
   */
  resolveReportTarget(testerId: string, matchId: string, now: number = this.clock()): ReportTarget | null {
    this.pruneHistoryOf(testerId, now);
    const entry = this.history.get(testerId)?.find((e) => e.matchId === matchId);
    if (!entry) return null;
    const current = this.matchByTester.get(testerId);
    const isCurrent = current !== undefined && partnerOf(current, testerId) === entry.partnerId;
    return { partnerId: entry.partnerId, isCurrent };
  }

  // ------------------------------------------------------------- operations

  /**
   * Adds an Eligible_Tester to the Tester_Queue (R6.1) and pairs if possible (R6.2).
   * A join while already queued or matched is ignored (R6.6).
   */
  join(testerId: string, privacyMode: boolean): MatchmakerCommand[] {
    if (this.queue.has(testerId) || this.matchByTester.has(testerId)) return [];
    const commands: MatchmakerCommand[] = [];
    this.enqueue(testerId, privacyMode, commands);
    this.pairQueued(commands, this.clock());
    return commands;
  }

  /** Removes a searching Tester from the Tester_Queue (R6.7). No-op otherwise. */
  cancel(testerId: string): MatchmakerCommand[] {
    this.queue.delete(testerId);
    return [];
  }

  /**
   * Stop (R7.2): removes the Tester from the Tester_Queue, or ends the Current_Match.
   * The partner is told `partner-left` and requeued (R7.3); the actor goes idle.
   */
  stop(testerId: string): MatchmakerCommand[] {
    if (this.queue.delete(testerId)) return [];
    const match = this.matchByTester.get(testerId);
    if (!match) return [];
    const commands: MatchmakerCommand[] = [];
    this.endMatch(match, 'stop', testerId, commands);
    this.requeue(partnerOf(match, testerId), match, commands);
    this.pairQueued(commands, this.clock());
    return commands;
  }

  /**
   * Next (R7.1): ends the Current_Match, notifies the partner, starts the pair's
   * Rematch_Cooldown (R6.10) and requeues both Testers (R7.1, R7.3). Either may be
   * paired at once with another compatible Tester (R6.11). No-op without a match.
   */
  next(testerId: string): MatchmakerCommand[] {
    const match = this.matchByTester.get(testerId);
    if (!match) return [];
    const now = this.clock();
    const commands: MatchmakerCommand[] = [];
    this.endMatch(match, 'next', testerId, commands);
    this.cooldowns.set(pairKey(match.a, match.b), { a: match.a, b: match.b, expiresAt: now + REMATCH_COOLDOWN_MS });
    this.requeue(testerId, match, commands);
    this.requeue(partnerOf(match, testerId), match, commands);
    this.pairQueued(commands, now);
    return commands;
  }

  /**
   * Called by moderation after a Block for (testerId, partnerId) is stored. Ends the
   * Tester's Current_Match with reason `blocked` if and only if its partner is
   * `partnerId` (R12.1, R12.2, R12.11), then requeues the actor (R12.1) and the
   * partner (R7.3). Otherwise nothing changes (R12.9). The new Block must already be
   * visible through `isBlocked` so the pair is not matched again (R6.3).
   */
  endForBlock(testerId: string, partnerId: string): MatchmakerCommand[] {
    const match = this.matchByTester.get(testerId);
    if (!match || partnerOf(match, testerId) !== partnerId) return [];
    const commands: MatchmakerCommand[] = [];
    this.endMatch(match, 'blocked', testerId, commands);
    this.requeue(testerId, match, commands);
    this.requeue(partnerId, match, commands);
    this.pairQueued(commands, this.clock());
    return commands;
  }

  /**
   * Periodic evaluation: ends Matches whose Reconnect_Grace elapsed (R7.6) or that
   * missed their connect deadline (R7.8, R7.9), prunes expired Rematch_Cooldowns and
   * Match_History, then re-runs pairing so requeued Testers and a cooldown pair still
   * waiting without another partner are matched without any Tester action (R6.12).
   */
  tick(now: number = this.clock()): MatchmakerCommand[] {
    const commands: MatchmakerCommand[] = [];
    for (const match of [...this.matches.values()]) {
      if (match.graceUntil !== null) {
        if (now >= match.graceUntil) this.expireGrace(match, commands, now);
      } else if (match.connectDeadline !== null && now >= match.connectDeadline) {
        this.endMatchForBoth(match, 'timeout', commands, now);
      }
    }
    for (const testerId of [...this.history.keys()]) this.pruneHistoryOf(testerId, now);
    this.pairQueued(commands, now);
    return commands;
  }

  /**
   * The Tester's Signaling_Socket closed (current socket only, never a replaced one).
   * A searching Tester leaves the queue (R6.7). A matched Tester keeps the Match for
   * RECONNECT_GRACE_MS and the partner is told `partner-reconnecting` (R7.4). When both
   * sockets are closed, the grace started by the first close is not extended.
   */
  disconnect(testerId: string): MatchmakerCommand[] {
    if (this.queue.delete(testerId)) return [];
    const match = this.matchByTester.get(testerId);
    if (!match || match.away.has(testerId)) return [];
    match.away.add(testerId);
    match.graceUntil ??= this.clock() + RECONNECT_GRACE_MS;
    const partner = partnerOf(match, testerId);
    if (match.away.has(partner)) return [];
    return [{ type: 'partner-reconnecting', testerId: partner, matchId: match.matchId }];
  }

  /**
   * A reconnected Tester asks to resume `matchId` (R7.5). Accepted only for the
   * Tester's own Current_Match while its socket is in an unexpired Reconnect_Grace:
   * the generation is incremented, the connect deadline restarts at CONNECT_TIMEOUT_MS
   * (both peers renegotiate and must report `peerConnected` at the new generation),
   * and `match-resumed` / `partner-resumed` go to the Tester and the partner, each
   * flagged for a freshly issued ICE_Config. `renegotiate` is `ice-restart` when the
   * Tester still holds its Peer_Connection (`peerAlive`), else `fresh`.
   *
   * - Unknown, old or foreign Match_ID: `match-ended` (`disconnect`) to the Tester only.
   * - Grace already elapsed: the Match ends exactly as in `tick` (the Tester gets
   *   `match-ended`, a present partner `partner-left` and is requeued).
   * - Tester's socket not in grace: `rejected` (`not-in-grace`), nothing changes.
   * - Generation cap reached: the Match ends for both with `connect-failed`.
   */
  resume(testerId: string, matchId: string, peerAlive: boolean): MatchmakerCommand[] {
    const now = this.clock();
    const match = this.matchByTester.get(testerId);
    if (!match || match.matchId !== matchId) {
      return [{ type: 'match-ended', testerId, matchId, reason: 'disconnect' }];
    }
    if (!match.away.has(testerId) || match.graceUntil === null) {
      return [{ type: 'rejected', testerId, request: 'resume', reason: 'not-in-grace' }];
    }
    const commands: MatchmakerCommand[] = [];
    if (now >= match.graceUntil) {
      this.expireGrace(match, commands, now);
      this.pairQueued(commands, now);
      return commands;
    }
    match.away.delete(testerId);
    if (match.gen >= MAX_NEGOTIATION_GENERATION) {
      this.endMatchForBoth(match, 'connect-failed', commands, now);
      return commands;
    }
    if (match.away.size === 0) match.graceUntil = null;
    this.advanceGeneration(match, now + CONNECT_TIMEOUT_MS);
    const renegotiate: Renegotiate = peerAlive ? 'ice-restart' : 'fresh';
    const partner = partnerOf(match, testerId);
    commands.push({ type: 'match-resumed', ...this.resumeFields(match, testerId, renegotiate) });
    commands.push({ type: 'partner-resumed', ...this.resumeFields(match, partner, renegotiate) });
    return commands;
  }

  /**
   * The Offerer reports ICE `failed` and asks for an ICE restart (R7.9). Accepted only
   * from the Offerer, for its Current_Match at the current generation, at most once per
   * generation, and while the partner's socket is open. On acceptance the generation is
   * incremented, the connect deadline becomes ICE_RESTART_GRACE_MS, and `negotiation`
   * goes to both Testers. A refused request returns `rejected` and changes nothing; a
   * request that would pass MAX_NEGOTIATION_GENERATION ends the Match for both with
   * `connect-failed`.
   */
  restartIce(testerId: string, matchId: string, gen: number): MatchmakerCommand[] {
    const reject = (reason: RejectReason): MatchmakerCommand[] => [
      { type: 'rejected', testerId, request: 'restart-ice', reason },
    ];
    const match = this.matchByTester.get(testerId);
    if (!match || match.matchId !== matchId || match.gen !== gen) return reject('stale');
    if (match.offerer !== testerId) return reject('not-offerer');
    if (match.restartedAtGen === gen) return reject('already-restarted');
    if (match.away.size > 0) return reject('partner-away');
    const now = this.clock();
    const commands: MatchmakerCommand[] = [];
    if (match.gen >= MAX_NEGOTIATION_GENERATION) {
      this.endMatchForBoth(match, 'connect-failed', commands, now);
      return commands;
    }
    match.restartedAtGen = gen;
    this.advanceGeneration(match, now + ICE_RESTART_GRACE_MS);
    for (const id of [match.a, match.b]) {
      commands.push({
        type: 'negotiation',
        testerId: id,
        matchId,
        gen: match.gen,
        reason: 'ice-restart',
        privacyMode: match.privacyMode[id] ?? false,
      });
    }
    return commands;
  }

  /**
   * A Tester reports that the Peer_Connection reached connected at `gen`. Either side
   * suffices; it stops the connect deadline until the next generation change. Stale
   * Match_ID or generation: ignored.
   */
  peerConnected(testerId: string, matchId: string, gen: number): MatchmakerCommand[] {
    const match = this.currentAt(testerId, matchId, gen);
    if (!match) return [];
    match.connectedAt ??= this.clock();
    match.connectDeadline = null;
    return [];
  }

  /**
   * A Tester reports that the Peer_Connection could not connect at `gen` (timeout,
   * ICE failure after the restart, relay failure). Ends the Match for both with
   * `connect-failed`; neither Tester is requeued, both see "Could not connect to your
   * partner" with Start (R7.8, R7.9, R9.6). Stale Match_ID or generation: ignored.
   */
  connectFailed(testerId: string, matchId: string, gen: number): MatchmakerCommand[] {
    const match = this.currentAt(testerId, matchId, gen);
    if (!match) return [];
    const commands: MatchmakerCommand[] = [];
    this.endMatchForBoth(match, 'connect-failed', commands, this.clock());
    return commands;
  }

  /**
   * Counts one ICE candidate forwarded from `testerId` in `matchId` (R8.7). The
   * signaling layer calls it after the forwarding guard allowed an `ice` message.
   * Ignored when `matchId` is not the Tester's Current_Match.
   */
  recordIceForwarded(testerId: string, matchId: string): void {
    const match = this.matchByTester.get(testerId);
    if (!match || match.matchId !== matchId) return;
    match.iceForwarded[testerId] = (match.iceForwarded[testerId] ?? 0) + 1;
  }

  // --------------------------------------------------------------- internals

  /** The Tester's Current_Match when `matchId` and `gen` are current, else undefined. */
  private currentAt(testerId: string, matchId: string, gen: number): Match | undefined {
    const match = this.matchByTester.get(testerId);
    return match && match.matchId === matchId && match.gen === gen ? match : undefined;
  }

  /** Increments the generation and restarts the connect deadline for it. */
  private advanceGeneration(match: Match, connectDeadline: number): void {
    match.gen += 1;
    match.connectedAt = null;
    match.connectDeadline = connectDeadline;
  }

  private resumeFields(match: Match, testerId: string, renegotiate: Renegotiate): ResumeFields {
    return {
      testerId,
      matchId: match.matchId,
      gen: match.gen,
      role: roleOf(match, testerId),
      privacyMode: match.privacyMode[testerId] ?? false,
      renegotiate,
      issueIceConfig: true,
    };
  }

  /**
   * Reconnect_Grace elapsed (R7.6): ends the Match with reason `disconnect`. Away
   * Testers get `match-ended` and are not requeued; a present partner gets
   * `partner-left` and is requeued (R7.3). Pairing is left to the caller.
   */
  private expireGrace(match: Match, commands: MatchmakerCommand[], now: number): void {
    this.removeMatch(match, now);
    for (const testerId of [match.a, match.b]) {
      if (match.away.has(testerId)) {
        commands.push({ type: 'match-ended', testerId, matchId: match.matchId, reason: 'disconnect' });
      } else {
        commands.push({ type: 'partner-left', testerId, matchId: match.matchId });
        this.requeue(testerId, match, commands);
      }
    }
  }

  private enqueue(testerId: string, privacyMode: boolean, commands: MatchmakerCommand[]): void {
    this.queue.set(testerId, { testerId, privacyMode, enqueuedAt: this.clock() });
    commands.push({ type: 'searching', testerId });
  }

  /**
   * Requeues a Tester of an ended Match with its join-time Privacy_Mode. A Tester whose
   * socket is closed (away) is not requeued; it is idle when it reconnects.
   */
  private requeue(testerId: string, match: Match, commands: MatchmakerCommand[]): void {
    if (match.away.has(testerId)) return;
    this.enqueue(testerId, match.privacyMode[testerId] ?? false, commands);
  }

  /** Removes the Match from all indexes and closes both Match_History entries. */
  private removeMatch(match: Match, now: number): void {
    // Prune before requeueing, so an expired cooldown of one of these Testers with a
    // third Tester is not kept alive by both being queued again later.
    this.pruneCooldowns(now);
    this.matches.delete(match.matchId);
    this.matchByTester.delete(match.a);
    this.matchByTester.delete(match.b);
    for (const testerId of [match.a, match.b]) {
      const entry = this.history.get(testerId)?.find((e) => e.matchId === match.matchId);
      if (entry) entry.endedAt = now;
    }
  }

  /**
   * Removes the Match and notifies both sides: `match-ended` to the actor and
   * `partner-left` to the partner. Requeueing is left to the caller.
   */
  private endMatch(
    match: Match,
    reason: MatchEndedReason,
    actor: string,
    commands: MatchmakerCommand[],
    now: number = this.clock(),
  ): void {
    this.removeMatch(match, now);
    commands.push({ type: 'match-ended', testerId: actor, matchId: match.matchId, reason });
    commands.push({ type: 'partner-left', testerId: partnerOf(match, actor), matchId: match.matchId });
  }

  /** Removes the Match and sends `match-ended` with `reason` to both Testers; no requeue. */
  private endMatchForBoth(match: Match, reason: MatchEndedReason, commands: MatchmakerCommand[], now: number): void {
    this.removeMatch(match, now);
    for (const testerId of [match.a, match.b]) {
      commands.push({ type: 'match-ended', testerId, matchId: match.matchId, reason });
    }
  }

  private pairTier(x: string, y: string, now: number): PairTier {
    const key = pairKey(x, y);
    // Blocks win over everything, including an expired cooldown (R6.3).
    if (this.isBlocked(key)) return null;
    const cooldown = this.cooldowns.get(key);
    if (cooldown === undefined) return 0;
    return now < cooldown.expiresAt ? null : 1;
  }

  /**
   * Drops cooldowns that have expired unless both Testers are still queued; those
   * stay as tier-1 markers until the pair is matched or one of them leaves.
   */
  private pruneCooldowns(now: number): void {
    for (const [key, { a, b, expiresAt }] of this.cooldowns) {
      if (now < expiresAt) continue;
      if (!this.queue.has(a) || !this.queue.has(b)) this.cooldowns.delete(key);
    }
  }

  /** Drops Match_History entries that ended more than REPORT_WINDOW_MS before `now`. */
  private pruneHistoryOf(testerId: string, now: number): void {
    const entries = this.history.get(testerId);
    if (!entries) return;
    const kept = entries.filter((e) => e.endedAt === null || now - e.endedAt <= REPORT_WINDOW_MS);
    if (kept.length === 0) this.history.delete(testerId);
    else if (kept.length !== entries.length) this.history.set(testerId, kept);
  }

  private addHistory(testerId: string, entry: HistoryEntry): void {
    const entries = this.history.get(testerId);
    if (entries) entries.push(entry);
    else this.history.set(testerId, [entry]);
  }

  /**
   * Pairs queued Testers at random until no matchable pair remains (R6.2).
   * Each round collects the matchable pairs of the best available tier and picks
   * one uniformly at random, so lower-priority pairs are only used when no better
   * pair exists: an expired-cooldown pair (tier 1) is matched only after every
   * fresh pair (tier 0) is used, and an active cooldown pair never (R6.10 to R6.12).
   * Tester counts are small (restricted cohort), so O(n²) is fine.
   */
  private pairQueued(commands: MatchmakerCommand[], now: number): void {
    this.pruneCooldowns(now);
    for (;;) {
      const ids = [...this.queue.keys()];
      let bestTier: number | null = null;
      let candidates: [string, string][] = [];
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const x = ids[i] as string;
          const y = ids[j] as string;
          const tier = this.pairTier(x, y, now);
          if (tier === null) continue;
          if (bestTier === null || tier < bestTier) {
            bestTier = tier;
            candidates = [[x, y]];
          } else if (tier === bestTier) {
            candidates.push([x, y]);
          }
        }
      }
      if (candidates.length === 0) return;
      const index = Math.min(candidates.length - 1, Math.floor(this.random() * candidates.length));
      const [x, y] = candidates[index] as [string, string];
      this.createMatch(x, y, commands, now);
    }
  }

  private createMatch(x: string, y: string, commands: MatchmakerCommand[], now: number): void {
    const ex = this.queue.get(x);
    const ey = this.queue.get(y);
    if (!ex || !ey) return;
    this.queue.delete(x);
    this.queue.delete(y);
    const [a, b] = x < y ? [x, y] : [y, x];
    let matchId = this.createMatchId();
    while (this.matches.has(matchId)) matchId = this.createMatchId();
    const match: Match = {
      matchId,
      a,
      b,
      offerer: a,
      privacyMode: { [x]: ex.privacyMode, [y]: ey.privacyMode },
      gen: INITIAL_NEGOTIATION_GENERATION,
      restartedAtGen: null,
      createdAt: now,
      connectedAt: null,
      connectDeadline: now + CONNECT_TIMEOUT_MS,
      graceUntil: null,
      away: new Set(),
      iceForwarded: { [a]: 0, [b]: 0 },
    };
    this.matches.set(matchId, match);
    this.matchByTester.set(a, match);
    this.matchByTester.set(b, match);
    // Pairing never selects an active cooldown, so any entry here has expired.
    this.cooldowns.delete(pairKey(a, b));
    this.addHistory(a, { matchId, partnerId: b, endedAt: null });
    this.addHistory(b, { matchId, partnerId: a, endedAt: null });
    for (const testerId of [a, b]) {
      commands.push({
        type: 'matched',
        testerId,
        matchId,
        gen: match.gen,
        role: roleOf(match, testerId),
        privacyMode: match.privacyMode[testerId] ?? false,
      });
    }
  }
}

/** The other Tester of a Match. */
export function partnerOf(match: Pick<Match, 'a' | 'b'>, testerId: string): string {
  return testerId === match.a ? match.b : match.a;
}

function roleOf(match: Pick<Match, 'offerer'>, testerId: string): Role {
  return testerId === match.offerer ? 'offerer' : 'answerer';
}
