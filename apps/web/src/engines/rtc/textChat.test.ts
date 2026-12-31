import { describe, expect, it, vi } from 'vitest';
import { CHAT_PROTOCOL_VERSION, MAX_CHAT_CODE_POINTS, serializeChatMessage } from '@josschat/shared';
import { CHAT_RATE_LIMIT, MAX_CHAT_HISTORY, createTextChatSession, type TextChatSnapshot } from './textChat';

const MATCH = 'match-aaaaaaaaaaaaaaaa';
const OTHER_MATCH = 'match-bbbbbbbbbbbbbbbb';

/** MOCK RTCDataChannel: an EventTarget with a settable readyState and a send log. */
class MockChannel extends EventTarget {
  readyState: RTCDataChannelState = 'connecting';
  readonly sent: string[] = [];
  closed = false;
  throwOnSend = false;
  send(data: string): void {
    if (this.throwOnSend) throw new Error('send failed');
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 'closed';
  }
  open(): void {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }
  deliver(data: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

const asChannel = (c: MockChannel) => c as unknown as RTCDataChannel;

function frame(messageId: number, text: string, matchId = MATCH): string {
  return serializeChatMessage({ v: CHAT_PROTOCOL_VERSION, type: 'chat', matchId, messageId, text });
}

function setup() {
  let time = 0;
  const snapshots: TextChatSnapshot[] = [];
  const log = vi.fn();
  const session = createTextChatSession({ matchId: MATCH, onChange: (s) => snapshots.push(s), now: () => time, log });
  const channel = new MockChannel();
  session.attach(asChannel(channel));
  channel.open();
  return {
    session,
    channel,
    log,
    snapshots,
    advance(ms: number) {
      time += ms;
    },
    texts: () => session.snapshot.messages.map((m) => `${m.from}:${m.text}`),
  };
}

describe('text chat session: sending', () => {
  it('sends a valid message, records it, and returns every rejection without sending', () => {
    const s = setup();
    expect(s.session.send('hi 👋')).toBe('sent');
    expect(JSON.parse(s.channel.sent[0]!)).toEqual({ v: 1, type: 'chat', matchId: MATCH, messageId: 1, text: 'hi 👋' });
    expect(s.session.send('   \n ')).toBe('empty');
    expect(s.session.send('😀'.repeat(MAX_CHAT_CODE_POINTS + 1))).toBe('too-long');
    expect(s.session.send('😀'.repeat(MAX_CHAT_CODE_POINTS))).toBe('sent');
    expect(s.channel.sent).toHaveLength(2);
    expect(s.texts()[0]).toBe('self:hi 👋');
  });

  it('limits outbound messages per window', () => {
    const s = setup();
    for (let i = 0; i < CHAT_RATE_LIMIT.count; i++) expect(s.session.send(`m${i}`)).toBe('sent');
    expect(s.session.send('one more')).toBe('rate-limited');
    s.advance(CHAT_RATE_LIMIT.windowMs);
    expect(s.session.send('later')).toBe('sent');
  });

  it('reports not-open and failed without recording the message', () => {
    const s = setup();
    s.channel.throwOnSend = true;
    expect(s.session.send('x')).toBe('failed');
    s.channel.readyState = 'closing';
    expect(s.session.send('x')).toBe('not-open');
    expect(s.session.snapshot.messages).toHaveLength(0);
  });
});

describe('text chat session: receiving', () => {
  it('accepts valid partner messages in order', () => {
    const s = setup();
    s.channel.deliver(frame(1, 'hello'));
    s.channel.deliver(frame(2, '🎉'));
    expect(s.texts()).toEqual(['partner:hello', 'partner:🎉']);
  });

  it('drops invalid, other-Match, repeated, older and over-rate messages, without logging text', () => {
    const s = setup();
    s.channel.deliver('{');
    s.channel.deliver(frame(1, '   '));
    s.channel.deliver(frame(1, 'secret from another match', OTHER_MATCH));
    s.channel.deliver(frame(5, 'ok'));
    s.channel.deliver(frame(5, 'repeat'));
    s.channel.deliver(frame(3, 'older'));
    for (let i = 6; i < 6 + CHAT_RATE_LIMIT.count; i++) s.channel.deliver(frame(i, `m${i}`));
    expect(s.texts()).toEqual(['partner:ok', 'partner:m6', 'partner:m7', 'partner:m8', 'partner:m9']);
    const reasons = s.log.mock.calls.map((c) => c[0]);
    expect(reasons).toEqual(expect.arrayContaining(['invalid-json', 'invalid-fields', 'stale', 'duplicate', 'rate-limited']));
    expect(JSON.stringify(s.log.mock.calls)).not.toContain('secret');
  });

  it('keeps the last messages only', () => {
    const s = setup();
    for (let i = 1; i <= MAX_CHAT_HISTORY + 3; i++) {
      s.advance(CHAT_RATE_LIMIT.windowMs);
      s.channel.deliver(frame(i, `m${i}`));
    }
    expect(s.session.snapshot.messages).toHaveLength(MAX_CHAT_HISTORY);
    expect(s.texts()[0]).toBe('partner:m4');
  });
});

describe('text chat session: reconnects and late events', () => {
  it('keeps the history across a peer rebuild and accepts a reloaded partner restarting at messageId 1', () => {
    const s = setup();
    s.channel.deliver(frame(1, 'before'));
    s.channel.deliver(frame(2, 'before 2'));
    s.session.detach();
    expect(s.channel.closed).toBe(true);
    expect(s.session.snapshot.status).toBe('waiting');
    const rebuilt = new MockChannel();
    s.session.attach(asChannel(rebuilt));
    rebuilt.open();
    rebuilt.deliver(frame(1, 'after reload'));
    expect(s.texts()).toEqual(['partner:before', 'partner:before 2', 'partner:after reload']);
    expect(s.session.send('reply')).toBe('sent');
    // Our own sequence continues: the partner's per-channel check restarts on its side too.
    expect(JSON.parse(rebuilt.sent[0]!).messageId).toBe(1);
  });

  it('is unaffected by an ICE restart, which keeps the same channel', () => {
    const s = setup();
    s.channel.deliver(frame(1, 'one'));
    s.session.attach(asChannel(s.channel));
    s.channel.deliver(frame(1, 'duplicate on the same channel'));
    s.channel.deliver(frame(2, 'two'));
    expect(s.texts()).toEqual(['partner:one', 'partner:two']);
  });

  it('ignores messages and events from a detached channel and after dispose', () => {
    const s = setup();
    const old = s.channel;
    s.session.detach();
    const fresh = new MockChannel();
    s.session.attach(asChannel(fresh));
    old.deliver(frame(1, 'late from the old peer'));
    old.dispatchEvent(new Event('open'));
    expect(s.session.snapshot.messages).toHaveLength(0);
    expect(s.session.snapshot.status).toBe('waiting');
    const count = s.snapshots.length;
    s.session.dispose();
    fresh.open();
    fresh.deliver(frame(1, 'after dispose'));
    expect(s.snapshots).toHaveLength(count);
    expect(s.session.send('x')).toBe('not-open');
  });

  it('reports unsupported for a missing channel, and closed when the channel closes', () => {
    const s = setup();
    s.channel.dispatchEvent(new Event('close'));
    expect(s.session.snapshot.status).toBe('closed');
    s.session.attach(null);
    expect(s.session.snapshot.status).toBe('unsupported');
  });
});

describe('text chat session regressions', () => {
  it('accepts every message of a legitimate sender despite transit jitter (1010 ms apart, 150 ms then 30 ms)', () => {
    let time = 0;
    const session = createTextChatSession({ matchId: MATCH, onChange: () => undefined, now: () => time });
    const channel = new MockChannel();
    session.attach(asChannel(channel));
    channel.open();
    for (let i = 0; i < 6; i++) {
      const sentAt = i * 1010;
      time = sentAt + (i === 0 ? 150 : 30);
      channel.deliver(frame(i + 1, `m${i + 1}`));
    }
    expect(session.snapshot.messages.map((m) => m.text)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  });

  it('still drops an inbound flood', () => {
    let time = 0;
    const log = vi.fn();
    const session = createTextChatSession({ matchId: MATCH, onChange: () => undefined, now: () => time, log });
    const channel = new MockChannel();
    session.attach(asChannel(channel));
    channel.open();
    for (let i = 1; i <= 20; i++) {
      time = i * 10;
      channel.deliver(frame(i, `spam ${i}`));
    }
    expect(session.snapshot.messages).toHaveLength(CHAT_RATE_LIMIT.count);
    expect(log).toHaveBeenCalledWith('rate-limited');
  });

  it('clears the history and snapshot on dispose', () => {
    const s = setup();
    s.channel.deliver(frame(1, 'private'));
    expect(s.session.snapshot.messages).toHaveLength(1);
    s.session.dispose();
    expect(s.session.snapshot.messages).toEqual([]);
    expect(s.session.snapshot.status).toBe('closed');
  });
});
