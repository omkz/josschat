<script lang="ts">
  // Text chat panel (M6.1), beside the remote video in Tester_Mode.
  // Messages are rendered with Svelte text interpolation only (escaped), never
  // as HTML or links (Requirement 2.1). The draft is cleared only after a
  // successful send and on a Match change (Requirements 2.5, 3.3).
  import { tick } from 'svelte';
  import { MAX_CHAT_CODE_POINTS, codePointLength, isBlankChatText, truncateCodePoints } from '@josschat/shared';
  import type { ChatSendResult, TextChatSnapshot } from '../../engines/rtc/textChat';
  import { TEXT_CHAT_TEXT, chatInputBlockedReason } from './chatText';

  interface Props {
    chat: TextChatSnapshot;
    /** True only while the Match is connected; sending also needs an open channel. */
    connected: boolean;
    onsend: (text: string) => ChatSendResult;
  }

  let { chat, connected, onsend }: Props = $props();
  let draft = $state('');
  let notice = $state<string | null>(null);
  let listEl = $state<HTMLOListElement | null>(null);
  // The Match the draft belongs to; a change clears it.
  let draftMatchId: string | null = null;

  const blockedReason = $derived(chatInputBlockedReason(connected, chat.status));
  const remaining = $derived(MAX_CHAT_CODE_POINTS - codePointLength(draft));

  $effect.pre(() => {
    const matchId = chat.matchId;
    if (matchId !== draftMatchId) {
      draftMatchId = matchId;
      draft = '';
      notice = null;
    }
  });

  // Keep the newest message in view.
  $effect(() => {
    void chat.messages.length;
    void tick().then(() => {
      if (listEl) listEl.scrollTop = listEl.scrollHeight;
    });
  });

  function onInput(event: Event): void {
    const input = event.currentTarget as HTMLTextAreaElement;
    const limited = truncateCodePoints(input.value, MAX_CHAT_CODE_POINTS);
    if (limited !== input.value) input.value = limited;
    draft = limited;
    notice = null;
  }

  const NOTICES: Partial<Record<ChatSendResult, string>> = {
    'rate-limited': TEXT_CHAT_TEXT.RATE_LIMITED,
    failed: TEXT_CHAT_TEXT.FAILED,
    'not-open': TEXT_CHAT_TEXT.NOT_OPEN,
  };

  function send(): void {
    if (blockedReason !== null || isBlankChatText(draft)) return;
    const result = onsend(draft);
    if (result === 'sent') {
      draft = '';
      notice = null;
      return;
    }
    // Every other result keeps the draft.
    notice = NOTICES[result] ?? null;
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey) return;
    // An IME composition uses Enter to confirm text; never send then.
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    send();
  }
</script>

<section class="chat" aria-labelledby="text-chat-heading" data-testid="text-chat">
  <h2 id="text-chat-heading" class="visually-hidden">{TEXT_CHAT_TEXT.HEADING}</h2>
  <ol class="messages" bind:this={listEl} aria-label={TEXT_CHAT_TEXT.LIST_LABEL} aria-live="polite" data-testid="chat-messages">
    {#each chat.messages as message (message.id)}
      <li class="message" data-from={message.from}>
        <span class="author">{message.from === 'self' ? TEXT_CHAT_TEXT.SELF : TEXT_CHAT_TEXT.PARTNER}</span>
        <span class="text">{message.text}</span>
      </li>
    {:else}
      <li class="empty">{TEXT_CHAT_TEXT.EMPTY}</li>
    {/each}
  </ol>
  <div class="compose">
    <label class="visually-hidden" for="chat-input">{TEXT_CHAT_TEXT.INPUT_LABEL}</label>
    <textarea
      id="chat-input"
      rows="2"
      value={draft}
      disabled={blockedReason !== null}
      aria-describedby="chat-input-status"
      data-testid="chat-input"
      oninput={onInput}
      onkeydown={onKeydown}
    ></textarea>
    <p id="chat-input-status" class="status" data-testid="chat-status">
      {#if blockedReason !== null}
        {blockedReason}
      {:else if notice !== null}
        <span role="alert">{notice}</span>
      {:else}
        {remaining} characters left
      {/if}
    </p>
  </div>
</section>

<style>
  .chat {
    min-height: 0;
    display: grid;
    grid-template-rows: minmax(0, 1fr) auto;
    gap: var(--space-2);
    padding: var(--space-2);
    background: var(--color-surface);
    border: var(--panel-border);
    border-radius: var(--panel-radius);
  }
  .messages {
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    align-content: start;
    gap: var(--space-2);
  }
  .message {
    display: grid;
    gap: 0.1rem;
    max-width: 90%;
  }
  .message[data-from='self'] {
    justify-self: end;
    text-align: end;
  }
  .author {
    color: var(--color-text-muted);
    font-size: 0.8em;
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .empty,
  .status {
    color: var(--color-text-muted);
    margin: 0;
  }
  .status [role='alert'] {
    color: var(--color-error);
  }
  textarea {
    width: 100%;
    box-sizing: border-box;
    resize: none;
    font: inherit;
    padding: var(--space-2);
    color: var(--color-text);
    background: var(--color-bg);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
  }
  textarea:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }
</style>
