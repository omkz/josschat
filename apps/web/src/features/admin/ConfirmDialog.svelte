<!--
  Confirmation_Dialog (R6.14). Render it only while a confirmation is pending
  (`{#if}` in the parent). It moves focus into the dialog on mount, traps Tab,
  closes on Escape or backdrop click (cancel) and returns focus to the element
  that was focused when it opened (the trigger). Cancel sends nothing: the
  parent only acts in `onConfirm`.
-->
<script lang="ts">
  import { onMount } from 'svelte';

  let {
    title,
    message,
    confirmLabel,
    onConfirm,
    onCancel,
  }: {
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => void;
    onCancel: () => void;
  } = $props();

  const uid = Math.random().toString(36).slice(2, 8);
  const titleId = `confirm-title-${uid}`;
  const messageId = `confirm-message-${uid}`;

  let dialogEl: HTMLDivElement | undefined = $state();
  let cancelButton: HTMLButtonElement | undefined = $state();

  onMount(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelButton?.focus();
    return () => {
      if (trigger !== null && trigger.isConnected) trigger.focus();
    };
  });

  function focusable(): HTMLElement[] {
    if (dialogEl === undefined) return [];
    return Array.from(dialogEl.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled])'));
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = focusable();
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const first = items[0] as HTMLElement;
    const last = items[items.length - 1] as HTMLElement;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !dialogEl?.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !dialogEl?.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="backdrop"
  role="presentation"
  onkeydown={onKeydown}
  onmousedown={(e) => {
    if (e.target === e.currentTarget) onCancel();
  }}
>
  <div
    bind:this={dialogEl}
    class="dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby={titleId}
    aria-describedby={messageId}
  >
    <h2 id={titleId}>{title}</h2>
    <p id={messageId}>{message}</p>
    <div class="actions">
      <button type="button" class="secondary" bind:this={cancelButton} onclick={onCancel}>Cancel</button>
      <button type="button" class="danger" onclick={onConfirm}>{confirmLabel}</button>
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: grid;
    place-items: center;
    padding: var(--space-4);
    background: rgb(0 0 0 / 0.65);
  }
  .dialog {
    width: 100%;
    max-width: 26rem;
    display: grid;
    gap: var(--space-3);
    padding: var(--space-5) var(--space-4);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    background: var(--color-surface);
    color: var(--color-text);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-2);
  }
  button {
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-4);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    background: var(--color-bg);
    color: var(--color-text);
    font-weight: var(--font-weight-strong);
    cursor: pointer;
  }
  button.danger {
    border-color: var(--color-error);
    color: var(--color-error);
  }
</style>
