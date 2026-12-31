/**
 * Text chat session: owns the Chat_Channel of one Match (M6.1).
 *
 * Framework-independent (no Svelte or UI imports), modelled on `interaction.ts`. One
 * session lives for one Match, so a new Match starts with no messages, a fresh
 * messageId counter and empty rate rings (Requirements 3.1, 3.3).
 *
 * Reconnects within the Match:
 * - an ICE restart keeps the Peer_Connection and its channel, so nothing changes;
 * - a peer rebuild (including a partner who reloaded the page and rejoined) delivers a
 *   new channel: `detach` releases the old one, `attach` takes the new one, and the
 *   history stays. Duplicate and order checks on `messageId` apply per attached channel
 *   and restart on each `attach`, so a fresh sequence from a reloaded partner is
 *   accepted. A reliable, ordered channel never duplicates, so no protection is lost.
 *
 * Late events: handlers check that their channel is still the attached one and that the
 * session is not disposed, so messages and events from an old channel or a previous
 * Match are ignored. Messages with another `matchId` are dropped.
 *
 * Failure isolation: every channel call is wrapped; a channel problem changes only this
 * snapshot and never throws into the chat controller (Requirement 4.1).
 *
 * Privacy: message text is never logged (Requirement 4.3). Discard reasons are logged
 * once per session at most, without content.
 */
import {
  CHAT_PROTOCOL_VERSION,
  MAX_CHAT_CODE_POINTS,
  codePointLength,
  isBlankChatText,
  parseChatMessage,
  serializeChatMessage,
  type ChatParseError,
} from '@josschat/shared';

/**
 * PROVISIONAL. At most `count` messages per `windowMs` when sending. Receiving allows the
 * same count per `windowMs - INBOUND_JITTER_MS`: transit-time differences can bring
 * arrivals up to that much closer together than the sends, and a legitimate sender must
 * never be dropped. An inbound flood is still capped.
 */
export const CHAT_RATE_LIMIT = Object.freeze({ count: 5, windowMs: 5000 });
/** PROVISIONAL. Largest transit-time difference between messages the inbound limit absorbs. */
export const INBOUND_JITTER_MS = 1000;
/** Messages kept for display; older ones are dropped. */
export const MAX_CHAT_HISTORY = 200;
const MAX_MESSAGE_ID = 2 ** 31 - 1;

export type TextChatStatus = 'unsupported' | 'waiting' | 'open' | 'closed';
export type ChatSendResult = 'sent' | 'empty' | 'too-long' | 'rate-limited' | 'not-open' | 'failed';
export type ChatDiscardReason = ChatParseError | 'wrong-channel' | 'stale' | 'rate-limited' | 'duplicate';

export interface ChatEntry {
  /** Unique within the session, for keyed rendering. */
  readonly id: number;
  readonly from: 'self' | 'partner';
  readonly text: string;
}

export interface TextChatSnapshot {
  readonly status: TextChatStatus;
  /** Match the session belongs to; `null` for the idle snapshot. */
  readonly matchId: string | null;
  readonly messages: readonly ChatEntry[];
}

export const IDLE_TEXT_CHAT: TextChatSnapshot = Object.freeze({ status: 'waiting', matchId: null, messages: Object.freeze([]) });

export interface TextChatSession {
  readonly snapshot: TextChatSnapshot;
  /** Takes the channel of the current Peer_Connection; `null` means unsupported. */
  attach(channel: RTCDataChannel | null): void;
  /** Removes the channel handlers and closes the channel; the history stays. */
  detach(): void;
  send(text: string): ChatSendResult;
  /** Detaches the channel; every later call is a no-op. Idempotent. */
  dispose(): void;
}

export interface TextChatSessionOptions {
  readonly matchId: string;
  readonly onChange: (snapshot: TextChatSnapshot) => void;
  /** Monotonic clock in ms; defaults to `performance.now`. */
  readonly now?: () => number;
  /** Receives each discard reason at most once per session, never message contents. */
  readonly log?: (reason: ChatDiscardReason) => void;
}

const defaultLog = (reason: ChatDiscardReason): void => {
  console.warn(`[text-chat] discarded message: ${reason}`);
};

interface AttachedChannel {
  readonly channel: RTCDataChannel;
  readonly onOpen: () => void;
  readonly onClose: () => void;
  readonly onMessage: (event: MessageEvent) => void;
}

function statusOf(channel: RTCDataChannel): TextChatStatus {
  try {
    switch (channel.readyState) {
      case 'open':
        return 'open';
      case 'connecting':
        return 'waiting';
      default:
        return 'closed';
    }
  } catch {
    return 'closed';
  }
}

/** Fixed-size ring of event times; admits an event when the oldest is outside the window. */
function createRateRing(windowMs: number) {
  const times: number[] = new Array<number>(CHAT_RATE_LIMIT.count).fill(Number.NEGATIVE_INFINITY);
  let index = 0;
  return {
    wouldAdmit: (at: number) => at - (times[index] ?? Number.NEGATIVE_INFINITY) >= windowMs,
    record(at: number) {
      times[index] = at;
      index = (index + 1) % CHAT_RATE_LIMIT.count;
    },
  };
}

export function createTextChatSession(options: TextChatSessionOptions): TextChatSession {
  const { matchId, onChange } = options;
  const now = options.now ?? (() => performance.now());
  const log = options.log ?? defaultLog;
  const logged = new Set<ChatDiscardReason>();
  const outbound = createRateRing(CHAT_RATE_LIMIT.windowMs);
  const inbound = createRateRing(CHAT_RATE_LIMIT.windowMs - INBOUND_JITTER_MS);
  let disposed = false;
  let attached: AttachedChannel | null = null;
  let status: TextChatStatus = 'waiting';
  let messages: readonly ChatEntry[] = Object.freeze([]);
  let nextEntryId = 1;
  let nextMessageId = 1;
  // Per attached channel: the last accepted partner messageId (see module comment).
  let highestReceived = 0;
  let snapshot: TextChatSnapshot = Object.freeze({ status, matchId, messages });

  function update(): void {
    if (disposed) return;
    if (snapshot.status === status && snapshot.messages === messages) return;
    snapshot = Object.freeze({ status, matchId, messages });
    try {
      onChange(snapshot);
    } catch {
      // A failing listener must not break the channel handlers.
    }
  }

  function append(from: ChatEntry['from'], text: string): void {
    const next = [...messages, Object.freeze({ id: nextEntryId++, from, text })];
    messages = Object.freeze(next.length > MAX_CHAT_HISTORY ? next.slice(next.length - MAX_CHAT_HISTORY) : next);
  }

  function discard(reason: ChatDiscardReason): void {
    if (logged.has(reason)) return;
    logged.add(reason);
    try {
      log(reason);
    } catch {
      // Logging must not break receiving.
    }
  }

  function receive(channel: RTCDataChannel, data: unknown): void {
    if (disposed || attached === null || attached.channel !== channel) {
      discard('wrong-channel');
      return;
    }
    const parsed = parseChatMessage(data);
    if (!parsed.ok) {
      discard(parsed.reason);
      return;
    }
    const message = parsed.message;
    if (message.matchId !== matchId) {
      discard('stale');
      return;
    }
    if (message.messageId <= highestReceived) {
      discard('duplicate');
      return;
    }
    const at = now();
    if (!inbound.wouldAdmit(at)) {
      discard('rate-limited');
      return;
    }
    inbound.record(at);
    highestReceived = message.messageId;
    append('partner', message.text);
    update();
  }

  function removeHandlers(entry: AttachedChannel): void {
    try {
      entry.channel.removeEventListener('open', entry.onOpen);
      entry.channel.removeEventListener('close', entry.onClose);
      entry.channel.removeEventListener('error', entry.onClose);
      entry.channel.removeEventListener('message', entry.onMessage);
    } catch {
      // A broken channel object; it is closed below and never used again.
    }
  }

  function release(): void {
    const entry = attached;
    if (entry === null) return;
    attached = null;
    removeHandlers(entry);
    try {
      entry.channel.close();
    } catch {
      // Already closed.
    }
  }

  function attachChannel(channel: RTCDataChannel): void {
    const isAttached = (): boolean => !disposed && attached !== null && attached.channel === channel;
    const entry: AttachedChannel = {
      channel,
      onOpen: () => {
        if (!isAttached()) return;
        status = 'open';
        update();
      },
      onClose: () => {
        if (!isAttached()) return;
        status = 'closed';
        update();
      },
      onMessage: (event: MessageEvent) => receive(channel, event.data),
    };
    try {
      channel.addEventListener('open', entry.onOpen);
      channel.addEventListener('close', entry.onClose);
      channel.addEventListener('error', entry.onClose);
      channel.addEventListener('message', entry.onMessage);
    } catch {
      removeHandlers(entry);
      try {
        channel.close();
      } catch {
        // Already closed.
      }
      status = 'closed';
      return;
    }
    attached = entry;
    highestReceived = 0;
    status = statusOf(channel);
  }

  return {
    get snapshot() {
      return snapshot;
    },
    attach(channel) {
      if (disposed) {
        try {
          channel?.close();
        } catch {
          // Already closed.
        }
        return;
      }
      if (attached !== null && attached.channel === channel) return;
      release();
      if (channel === null) status = 'unsupported';
      else attachChannel(channel);
      update();
    },
    detach() {
      if (disposed || attached === null) return;
      release();
      status = 'waiting';
      update();
    },
    send(text) {
      if (disposed) return 'not-open';
      if (isBlankChatText(text)) return 'empty';
      if (codePointLength(text) > MAX_CHAT_CODE_POINTS) return 'too-long';
      if (attached === null || statusOf(attached.channel) !== 'open') return 'not-open';
      const at = now();
      if (!outbound.wouldAdmit(at)) return 'rate-limited';
      if (nextMessageId > MAX_MESSAGE_ID) return 'failed';
      const raw = serializeChatMessage({ v: CHAT_PROTOCOL_VERSION, type: 'chat', matchId, messageId: nextMessageId, text });
      try {
        attached.channel.send(raw);
      } catch {
        return 'failed';
      }
      nextMessageId += 1;
      outbound.record(at);
      append('self', text);
      update();
      return 'sent';
    },
    dispose() {
      if (disposed) return;
      release();
      disposed = true;
      // Drop the history: nothing of the Match stays readable after disposal (no onChange).
      messages = Object.freeze([]);
      status = 'closed';
      snapshot = Object.freeze({ status, matchId, messages });
    },
  };
}
