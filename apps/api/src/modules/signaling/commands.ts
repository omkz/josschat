/**
 * Pure mapping from Matchmaker commands to server Signaling_Messages
 * (R6.2, R7.1 to R7.9, R9.1, R9.4, R9.5).
 *
 * Every `matched`, `match-resumed`, `partner-resumed` and `negotiation` gets
 * its own freshly issued ICE_Config for its recipient, so both peers of a
 * resumed or ICE-restarted Match apply new TURN credentials. A recipient in Privacy_Mode gets a relay-only
 * ICE_Config (TURN entries only). When no relay is available for such a
 * recipient, the mapping returns `relay-unavailable` instead of a message, and
 * the caller ends the Match. It never falls back to a direct connection.
 */
import { PROTOCOL_VERSION, type IceConfig, type ServerMessage } from '@josschat/shared';
import type { MatchmakerCommand } from '../matchmaking/matchmaker';
import { errorMessage } from './inbound';

/**
 * Issues a fresh ICE_Config for one recipient. Returns null when `privacyMode`
 * is on and no relay (TURN) entry can be issued.
 */
export type IceConfigIssuer = (privacyMode: boolean) => IceConfig | null;

export type CommandOutcome =
  | { readonly kind: 'send'; readonly testerId: string; readonly message: ServerMessage }
  /** A Privacy_Mode recipient cannot get a relay: the Match must end (R9.5, R9.6). */
  | { readonly kind: 'relay-unavailable'; readonly testerId: string; readonly matchId: string; readonly gen: number };

const RELAY_URL = /^turns?:/i;

/** Keeps only TURN URLs, so the ICE_Config cannot yield direct (non-relay) candidates. */
export function relayOnlyIceConfig(config: IceConfig): IceConfig {
  const iceServers = [];
  for (const server of config.iceServers) {
    const urls = server.urls.filter((url) => RELAY_URL.test(url));
    if (urls.length > 0) iceServers.push({ ...server, urls });
  }
  return { iceServers };
}

export function mapCommand(command: MatchmakerCommand, issueIceConfig: IceConfigIssuer): CommandOutcome {
  const v = PROTOCOL_VERSION;
  const send = (message: ServerMessage): CommandOutcome => ({ kind: 'send', testerId: command.testerId, message });

  switch (command.type) {
    case 'searching':
      return send({ v, type: 'searching' });
    case 'matched': {
      const iceConfig = issueIceConfig(command.privacyMode);
      if (iceConfig === null) return relayUnavailable(command);
      const { matchId, gen, role } = command;
      return send({ v, type: 'matched', matchId, gen, role, iceConfig });
    }
    case 'match-resumed': {
      const iceConfig = issueIceConfig(command.privacyMode);
      if (iceConfig === null) return relayUnavailable(command);
      const { matchId, gen, role, privacyMode, renegotiate } = command;
      return send({ v, type: 'match-resumed', matchId, gen, role, iceConfig, privacyMode, renegotiate });
    }
    case 'partner-resumed': {
      const iceConfig = issueIceConfig(command.privacyMode);
      if (iceConfig === null) return relayUnavailable(command);
      const { matchId, gen, renegotiate } = command;
      return send({ v, type: 'partner-resumed', matchId, gen, iceConfig, renegotiate });
    }
    case 'negotiation': {
      // An ICE restart gathers new candidates, so it needs unexpired TURN credentials.
      const iceConfig = issueIceConfig(command.privacyMode);
      if (iceConfig === null) return relayUnavailable(command);
      const { matchId, gen, reason } = command;
      return send({ v, type: 'negotiation', matchId, gen, reason, iceConfig });
    }
    case 'partner-reconnecting':
      return send({ v, type: 'partner-reconnecting', matchId: command.matchId });
    case 'partner-left':
      return send({ v, type: 'partner-left', matchId: command.matchId });
    case 'match-ended':
      return send({ v, type: 'match-ended', matchId: command.matchId, reason: command.reason });
    case 'rejected':
      return send(errorMessage('request-rejected'));
  }
}

function relayUnavailable(command: { testerId: string; matchId: string; gen: number }): CommandOutcome {
  return { kind: 'relay-unavailable', testerId: command.testerId, matchId: command.matchId, gen: command.gen };
}
