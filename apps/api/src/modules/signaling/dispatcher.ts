/**
 * Connects the Matchmaker and the forwarding guard to the Signaling_Socket
 * (R4.4, R4.5, R6.1, R6.2, R7.1 to R7.9, R9.1, R9.5, R15.1).
 *
 * - `dispatch` handles validated messages of a Tester's current socket.
 *   Messages of one socket are processed strictly in arrival order; while an
 *   async step (the eligibility check of `join`) runs, later messages of the
 *   same socket wait behind it. After every await the lease is re-checked, so
 *   a replaced or closed socket cannot modify the queue or a Match.
 * - `execute` turns Matchmaker commands into server messages and sends each to
 *   the addressed Tester's current open socket. Commands for a Tester without
 *   one are dropped (only ids are logged).
 * - A single interval calls `Matchmaker.tick`, which ends expired graces and
 *   connect deadlines and pairs waiting Testers, including a cooldown pair
 *   whose Rematch_Cooldown expired (R6.12).
 *
 * Nothing here logs SDP, ICE candidates, emails or IP addresses (R15.1): log
 * calls receive only ids and codes, and the logger drops anything else.
 */
import {
  PROTOCOL_VERSION,
  serializeSignalingMessage,
  type ClientMessage,
  type ErrorCode,
  type HelloState,
  type IceConfig,
  type ServerMessage,
} from '@josschat/shared';
import type { IceCredentialProvider } from '../../infrastructure/ice/iceCredentialProvider';
import type { Logger } from '../../infrastructure/logger';
import type { SessionInfo } from '../auth/session';
import type { Matchmaker, MatchmakerCommand } from '../matchmaking/matchmaker';
import type { Eligibility } from '../users/service';
import { mapCommand, relayOnlyIceConfig, type CommandOutcome, type IceConfigIssuer } from './commands';
import { decideForward } from './forwarding';
import { errorMessage, type MessageDispatch } from './inbound';
import type { IntervalTimers } from './lifecycle';
import type { ConnectionLease, ConnectionRegistry } from './registry';

/** Interval of the Matchmaker tick. Deadlines are seconds long, so 1 s resolution suffices. */
export const MATCHMAKER_TICK_MS = 1_000;

/**
 * Most messages of one socket that may wait behind an unfinished async step.
 * The per-connection rate limit already bounds the inflow; this caps memory if
 * the eligibility check stalls.
 */
export const MAX_PENDING_MESSAGES = 64;

/** Eligibility of the session's Tester (R4.4, R4.5, R6.5). May be sync or async. */
export type EligibilityCheck = (session: SessionInfo, now: Date) => Eligibility | Promise<Eligibility>;

export interface SignalingDispatcherOptions {
  readonly matchmaker: Matchmaker;
  readonly registry: Pick<ConnectionRegistry, 'current'>;
  readonly ice: IceCredentialProvider;
  readonly checkEligibility: EligibilityCheck;
  readonly logger: Logger;
  /** Wall clock in milliseconds: Matchmaker tick time and TURN credential expiry. Defaults to `Date.now`. */
  readonly now?: () => number;
  readonly timers?: IntervalTimers;
  readonly tickIntervalMs?: number;
}

export interface SignalingDispatcher {
  /**
   * Call for every accepted socket before `hello` is sent. Records the session
   * for eligibility checks. A Tester whose Current_Match is still marked
   * present gets a new socket only by replacing an older one; the Match then
   * enters Reconnect_Grace, so the new socket sees `resumable` and can resume.
   */
  onAccepted(lease: ConnectionLease, session: SessionInfo): void;
  readonly dispatch: MessageDispatch;
  /** The Tester's current socket closed (registry `onTesterDisconnected`). */
  onTesterDisconnected(lease: ConnectionLease): void;
  /** `hello.state` for the Tester (lifecycle `getHelloState`). */
  getHelloState(testerId: string): HelloState;
  /** Executes Matchmaker commands (also used by moderation for `endForBlock`). */
  execute(commands: readonly MatchmakerCommand[]): void;
  /** Resolves once every pending asynchronous ICE issuance was delivered or dropped (tests). */
  drained(): Promise<void>;
  /** Resolves once every message queued for the lease so far was handled (tests). */
  settled(lease: ConnectionLease): Promise<void>;
  /** Starts the single Matchmaker tick interval. Idempotent. */
  start(): void;
  /** Clears the tick interval (server shutdown). Idempotent. */
  stop(): void;
}

const realTimers: IntervalTimers = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

type SignalOf<T extends ClientMessage['type']> = Extract<ClientMessage, { type: T }>;

interface Serial {
  tail: Promise<void>;
  pending: number;
}

export function createSignalingDispatcher(options: SignalingDispatcherOptions): SignalingDispatcher {
  const {
    matchmaker,
    registry,
    ice,
    checkEligibility,
    logger,
    now = () => Date.now(),
    timers = realTimers,
    tickIntervalMs = MATCHMAKER_TICK_MS,
  } = options;

  const sessions = new Map<ConnectionLease, SessionInfo>();
  const serials = new Map<ConnectionLease, Serial>();
  let tickHandle: unknown = null;

  const ids = (lease: ConnectionLease) => ({ testerId: lease.testerId, socketGeneration: lease.generation });

  /** The Tester's current, unreleased lease with an open socket, or undefined. */
  function openLease(testerId: string): ConnectionLease | undefined {
    const lease = registry.current(testerId);
    return lease !== undefined && !lease.isReleased() && lease.conn.isOpen() ? lease : undefined;
  }

  function deliver(testerId: string, message: ServerMessage): void {
    const lease = openLease(testerId);
    if (lease === undefined) {
      logger.info('ws.command-dropped', { testerId, code: message.type });
      return;
    }
    lease.conn.send(serializeSignalingMessage(message));
  }

  function sendError(lease: ConnectionLease, code: ErrorCode): void {
    if (lease.isCurrent() && lease.conn.isOpen()) lease.conn.send(serializeSignalingMessage(errorMessage(code)));
  }

  /**
   * Fresh ICE_Config per recipient; relay-only for Privacy_Mode, null when no relay exists (R9.4, R9.5).
   * Synchronous for STUN-only and coturn. For an asynchronous provider (Cloudflare) it returns a
   * promise; a rejection or an empty relay set is null, so Privacy_Mode never downgrades.
   */
  const issueIceConfig: IceConfigIssuer = (privacyMode) => {
    if (privacyMode && !ice.relayAvailable) return null;
    const finish = (config: IceConfig): IceConfig | null => {
      if (!privacyMode) return config;
      const relay = relayOnlyIceConfig(config);
      return relay.iceServers.length > 0 ? relay : null;
    };
    const issued = ice.issue(now());
    if (!(issued instanceof Promise)) return finish(issued);
    return issued.then(finish, () => {
      logger.warn('ice.issue-failed', { code: 'issue-rejected' });
      return null;
    });
  };

  function logCommand(command: MatchmakerCommand): void {
    switch (command.type) {
      case 'matched':
      case 'match-resumed':
        logger.info(`match.${command.type}`, {
          testerId: command.testerId,
          matchId: command.matchId,
          negotiationGeneration: command.gen,
        });
        return;
      case 'match-ended':
        logger.info('match.ended', { testerId: command.testerId, matchId: command.matchId, code: command.reason });
        return;
      case 'rejected':
        logger.warn('match.request-rejected', { testerId: command.testerId, code: command.reason });
        return;
      default:
        return;
    }
  }

  /**
   * Per-tester delivery chain, only while an asynchronous issuance is pending. Messages for a
   * Tester stay in command order (`matched` before a later `match-ended`), and delivery checks
   * the Tester's current open socket after the await, so a closed or replaced socket gets nothing.
   * Matchmaker state is never held across an await: commands were already produced.
   */
  const outboxes = new Map<string, Promise<void>>();

  function execute(commands: readonly MatchmakerCommand[]): void {
    /** Matches that must end because a Privacy_Mode recipient has no relay. */
    const relayFailures = new Map<string, { testerId: string; gen: number; testers: Set<string> }>();
    const settle = (command: MatchmakerCommand, outcome: CommandOutcome): void => {
      if (outcome.kind === 'relay-unavailable') {
        const failure = relayFailures.get(outcome.matchId) ?? {
          testerId: outcome.testerId,
          gen: outcome.gen,
          testers: new Set<string>(),
        };
        failure.testers.add(outcome.testerId);
        relayFailures.set(outcome.matchId, failure);
        return;
      }
      if ('matchId' in command && relayFailures.has(command.matchId) && isSetupCommand(command)) return;
      logCommand(command);
      deliver(outcome.testerId, outcome.message);
    };
    // Never fall back to a direct connection (R9.5, R9.6): explain, then end the Match.
    const finishFailures = (): void => {
      for (const [matchId, failure] of relayFailures) {
        logger.warn('match.relay-unavailable', { testerId: failure.testerId, matchId, code: 'relay-unavailable' });
        for (const testerId of failure.testers) deliver(testerId, errorMessage('relay-unavailable'));
        execute(matchmaker.connectFailed(failure.testerId, matchId, failure.gen));
      }
    };
    const steps: Promise<void>[] = [];
    for (const command of commands) {
      if ('matchId' in command && relayFailures.has(command.matchId) && isSetupCommand(command)) continue;
      const outcome = mapCommand(command, issueIceConfig);
      const tester = command.testerId;
      const tail = outboxes.get(tester);
      if (!(outcome instanceof Promise) && tail === undefined) {
        settle(command, outcome);
        continue;
      }
      const step: Promise<void> = Promise.all([tail, outcome])
        .then(([, resolved]) => settle(command, resolved))
        .catch(() => logger.error('ws.dispatch-error', { testerId: tester, code: command.type }));
      outboxes.set(tester, step);
      void step.then(() => {
        if (outboxes.get(tester) === step) outboxes.delete(tester);
      });
      steps.push(step);
    }
    if (steps.length === 0) return finishFailures();
    void Promise.all(steps)
      .then(finishFailures)
      .catch(() => logger.error('ws.dispatch-error', { code: 'execute' }));
  }

  /** Synchronous when the eligibility check is (better-sqlite3); otherwise resumes after the await. */
  function join(lease: ConnectionLease, privacyMode: boolean): void | Promise<void> {
    const session = sessions.get(lease);
    if (session === undefined) return sendError(lease, 'not-eligible');
    const eligibility = checkEligibility(session, new Date(now()));
    if (eligibility instanceof Promise) {
      return eligibility.then((result) => completeJoin(lease, privacyMode, result));
    }
    completeJoin(lease, privacyMode, eligibility);
  }

  function completeJoin(lease: ConnectionLease, privacyMode: boolean, eligibility: Eligibility): void {
    // The socket may have been replaced or closed while an async check ran.
    if (!lease.isCurrent()) return;
    if (!eligibility.eligible) {
      logger.info('match.join-refused', { ...ids(lease), code: eligibility.reason });
      return sendError(lease, eligibility.reason);
    }
    if (privacyMode && !ice.relayAvailable) {
      logger.info('match.join-refused', { ...ids(lease), code: 'relay-unavailable' });
      return sendError(lease, 'relay-unavailable');
    }
    execute(matchmaker.join(lease.testerId, privacyMode));
  }

  function forward(lease: ConnectionLease, message: SignalOf<'offer' | 'answer' | 'ice'>): void {
    const senderId = lease.testerId;
    const match = matchmaker.forwardingViewOf(senderId);
    const decision = decideForward({
      senderId,
      message,
      senderSocketCurrent: lease.isCurrent(),
      match,
      partnerSocketOpen: match !== null && openLease(match.partnerId) !== undefined,
    });
    // Discarded signals are normal around Match changes and are not logged.
    if (!decision.forward) return;
    const { matchId, gen } = message;
    const v = PROTOCOL_VERSION;
    const outbound: ServerMessage =
      message.type === 'ice'
        ? { v, type: 'ice', matchId, gen, candidate: message.candidate }
        : { v, type: message.type, matchId, gen, sdp: message.sdp };
    deliver(decision.to, outbound);
    if (message.type === 'ice') matchmaker.recordIceForwarded(senderId, matchId);
  }

  /** Handles one message; returns a promise only when an async step is involved. */
  function handle(lease: ConnectionLease, message: ClientMessage): void | Promise<void> {
    if (!lease.isCurrent()) return;
    const id = lease.testerId;
    switch (message.type) {
      case 'join':
        return join(lease, message.privacyMode);
      case 'cancel':
        return execute(matchmaker.cancel(id));
      case 'next':
        // A Next for an earlier Match must not end the current one.
        if (matchmaker.currentMatch(id)?.matchId !== message.matchId) return;
        return execute(matchmaker.next(id));
      case 'stop':
        return execute(matchmaker.stop(id));
      case 'resume':
        return execute(matchmaker.resume(id, message.matchId, message.peerAlive));
      case 'restart-ice':
        return execute(matchmaker.restartIce(id, message.matchId, message.gen));
      case 'peer-connected':
        return execute(matchmaker.peerConnected(id, message.matchId, message.gen));
      case 'connect-failed':
        logger.info('match.connect-failed-reported', { testerId: id, matchId: message.matchId, code: message.reason });
        return execute(matchmaker.connectFailed(id, message.matchId, message.gen));
      case 'offer':
      case 'answer':
      case 'ice':
        return forward(lease, message);
      case 'pong':
        return;
    }
  }

  /** Runs `handle`; failures are logged with ids only and answered with `internal`. */
  function run(lease: ConnectionLease, message: ClientMessage): Promise<void> | undefined {
    const fail = () => {
      logger.error('ws.dispatch-error', { ...ids(lease), code: message.type });
      sendError(lease, 'internal');
    };
    try {
      const result = handle(lease, message);
      return result === undefined ? undefined : result.catch(fail);
    } catch {
      fail();
      return undefined;
    }
  }

  function track(lease: ConnectionLease, serial: Serial, step: Promise<void>): void {
    serial.tail = step.finally(() => {
      serial.pending -= 1;
      if (serial.pending === 0 && serials.get(lease) === serial) serials.delete(lease);
    });
  }

  const dispatch: MessageDispatch = (lease, message) => {
    if (!lease.isCurrent() || lease.isReleased()) return;
    const serial = serials.get(lease);
    if (serial === undefined) {
      // Nothing pending: handle now, and queue later messages only if this one is async.
      const result = run(lease, message);
      if (result === undefined) return;
      const created: Serial = { tail: Promise.resolve(), pending: 1 };
      serials.set(lease, created);
      track(lease, created, result);
      return;
    }
    if (serial.pending >= MAX_PENDING_MESSAGES) {
      logger.warn('ws.dispatch-backlog', { ...ids(lease), code: message.type });
      return;
    }
    serial.pending += 1;
    track(
      lease,
      serial,
      serial.tail.then(() => run(lease, message)),
    );
  };

  return {
    onAccepted(lease, session) {
      if (!lease.isCurrent()) return;
      sessions.set(lease, session);
      // Queued messages of a released lease still drain (each is a no-op once the
      // lease is not current) and their entry is removed when the chain settles.
      lease.onRelease(() => sessions.delete(lease));
      const match = matchmaker.currentMatch(lease.testerId);
      if (match !== undefined && !match.away.has(lease.testerId)) {
        execute(matchmaker.disconnect(lease.testerId));
      }
    },

    dispatch,

    onTesterDisconnected(lease) {
      execute(matchmaker.disconnect(lease.testerId));
    },

    getHelloState(testerId) {
      const resumable = matchmaker.resumableMatch(testerId, now());
      if (resumable !== null) return { kind: 'resumable', matchId: resumable.matchId, role: resumable.role };
      return matchmaker.stateOf(testerId).kind === 'searching' ? { kind: 'searching' } : { kind: 'idle' };
    },

    execute,

    async drained() {
      while (outboxes.size > 0) await Promise.all([...outboxes.values()]);
    },

    async settled(lease) {
      let serial = serials.get(lease);
      while (serial !== undefined) {
        await serial.tail;
        serial = serials.get(lease);
      }
    },

    start() {
      if (tickHandle !== null) return;
      tickHandle = timers.setInterval(() => {
        try {
          execute(matchmaker.tick(now()));
        } catch {
          logger.error('match.tick-error');
        }
      }, tickIntervalMs);
    },

    stop() {
      if (tickHandle === null) return;
      timers.clearInterval(tickHandle);
      tickHandle = null;
    },
  };
}

/** Commands that set up or renegotiate a Match; skipped once the Match is ending for lack of relay. */
function isSetupCommand(command: MatchmakerCommand): boolean {
  return (
    command.type === 'matched' ||
    command.type === 'match-resumed' ||
    command.type === 'partner-resumed' ||
    command.type === 'negotiation'
  );
}
