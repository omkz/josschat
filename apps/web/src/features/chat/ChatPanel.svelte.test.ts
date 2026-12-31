// @vitest-environment jsdom
/**
 * Text chat panel (M6.1 Requirements 1-3). jsdom has no IME: composition is
 * simulated with `isComposing` and `keyCode 229` on the keydown event, which
 * is what browsers report during a composition.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_CHAT_CODE_POINTS } from '@josschat/shared';
import type { ChatSendResult, TextChatSnapshot } from '../../engines/rtc/textChat';
import ChatPanel from './ChatPanel.svelte';
import { TEXT_CHAT_TEXT } from './chatText';

const MATCH_A = 'match-aaaaaaaaaaaaaaaa';
const MATCH_B = 'match-bbbbbbbbbbbbbbbb';

let mounted: ReturnType<typeof mount> | null = null;
afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

function chat(overrides: Partial<TextChatSnapshot> = {}): TextChatSnapshot {
  return { status: 'open', matchId: MATCH_A, messages: [], ...overrides };
}

function render(initial: { chat?: TextChatSnapshot; connected?: boolean; result?: ChatSendResult } = {}) {
  const props = $state({ chat: initial.chat ?? chat(), connected: initial.connected ?? true });
  let result: ChatSendResult = initial.result ?? 'sent';
  const onsend = vi.fn((_text: string) => result);
  mounted = mount(ChatPanel, {
    target: document.body,
    props: {
      get chat() {
        return props.chat;
      },
      get connected() {
        return props.connected;
      },
      onsend,
    },
  });
  flushSync();
  const input = () => document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
  const status = () => document.querySelector('[data-testid="chat-status"]')!.textContent!.trim();
  const type = (text: string) => {
    input().value = text;
    input().dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  };
  const key = (init: KeyboardEventInit & { keyCode?: number }) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    if (init.keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: init.keyCode });
    input().dispatchEvent(event);
    flushSync();
    return event;
  };
  return { props, onsend, input, status, type, key, setResult: (r: ChatSendResult) => (result = r) };
}

describe('ChatPanel', () => {
  it('sends on Enter and clears the input; Shift+Enter does not send', () => {
    const p = render();
    p.type('hello 👋');
    p.key({ shiftKey: true });
    expect(p.onsend).not.toHaveBeenCalled();
    const event = p.key({});
    expect(event.defaultPrevented).toBe(true);
    expect(p.onsend).toHaveBeenCalledWith('hello 👋');
    expect(p.input().value).toBe('');
  });

  it('never sends during IME composition', () => {
    const p = render();
    p.type('にほんご');
    p.key({ isComposing: true });
    p.key({ keyCode: 229 });
    expect(p.onsend).not.toHaveBeenCalled();
    expect(p.input().value).toBe('にほんご');
  });

  it('does not send whitespace-only text', () => {
    const p = render();
    p.type('   \n  ');
    p.key({});
    expect(p.onsend).not.toHaveBeenCalled();
  });

  it('keeps the draft and shows a notice when sending fails', () => {
    const p = render({ result: 'rate-limited' });
    p.type('again');
    p.key({});
    expect(p.input().value).toBe('again');
    expect(p.status()).toBe(TEXT_CHAT_TEXT.RATE_LIMITED);
    p.setResult('failed');
    p.key({});
    expect(p.input().value).toBe('again');
    expect(p.status()).toBe(TEXT_CHAT_TEXT.FAILED);
  });

  it('stops at 500 code points, counting emoji once, and shows the remaining count', () => {
    const p = render();
    p.type('😀'.repeat(MAX_CHAT_CODE_POINTS + 5));
    expect([...p.input().value]).toHaveLength(MAX_CHAT_CODE_POINTS);
    expect(p.status()).toBe('0 characters left');
    p.type('abc');
    expect(p.status()).toBe(`${MAX_CHAT_CODE_POINTS - 3} characters left`);
  });

  it('shows markup-looking text literally, never as HTML', () => {
    render({
      chat: chat({
        messages: [
          { id: 1, from: 'partner', text: '<img src=x onerror=alert(1)> <a href="https://x">link</a>' },
          { id: 2, from: 'self', text: 'line 1\nline 2' },
        ],
      }),
    });
    const list = document.querySelector('[data-testid="chat-messages"]')!;
    expect(list.querySelector('img, a, script')).toBeNull();
    expect(list.textContent).toContain('<img src=x onerror=alert(1)>');
    expect([...list.querySelectorAll('li')].map((li) => li.getAttribute('data-from'))).toEqual(['partner', 'self']);
  });

  it('disables the input with a reason while the channel is not open or there is no Match', () => {
    const p = render({ chat: chat({ status: 'waiting' }) });
    expect(p.input().disabled).toBe(true);
    expect(p.status()).toBe(TEXT_CHAT_TEXT.WAITING);
    p.props.chat = chat({ status: 'unsupported' });
    flushSync();
    expect(p.status()).toBe(TEXT_CHAT_TEXT.UNSUPPORTED);
    p.props.chat = chat({ status: 'open' });
    p.props.connected = false;
    flushSync();
    expect(p.input().disabled).toBe(true);
    expect(p.status()).toBe(TEXT_CHAT_TEXT.NO_MATCH);
    p.props.connected = true;
    flushSync();
    expect(p.input().disabled).toBe(false);
  });

  it('disables the input in a Match that is not connected, even with an open channel', () => {
    const p = render({ chat: chat({ status: 'open' }), connected: false });
    expect(p.input().disabled).toBe(true);
    expect(p.status()).toBe(TEXT_CHAT_TEXT.NO_MATCH);
    p.type('x');
    p.key({});
    expect(p.onsend).not.toHaveBeenCalled();
  });

  it('clears the draft and notice on a Match change', () => {
    const p = render({ result: 'failed' });
    p.type('unsent draft');
    p.key({});
    expect(p.status()).toBe(TEXT_CHAT_TEXT.FAILED);
    p.props.chat = chat({ matchId: MATCH_B });
    flushSync();
    expect(p.input().value).toBe('');
    expect(p.status()).toBe(`${MAX_CHAT_CODE_POINTS} characters left`);
  });
});
