<!--
  Brand_Header (M2.5 R9.1, R4.6). The JossChat wordmark, which links to `/`,
  and an optional `status` snippet for the Connection_Status. The header pads
  itself by the top and side safe-area insets. It has no heading: each view
  owns its single level-one heading.
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  let { status }: { status?: Snippet } = $props();
</script>

<header class="brand-header">
  <a class="wordmark" href="/" aria-label="JossChat home"><span>Joss</span><span class="accent">Chat</span></a>
  {#if status}
    <div class="status">{@render status()}</div>
  {/if}
</header>

<style>
  .brand-header {
    min-height: var(--header-height);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding-top: max(var(--space-2), env(safe-area-inset-top));
    padding-right: max(var(--space-4), env(safe-area-inset-right));
    padding-bottom: var(--space-2);
    padding-left: max(var(--space-4), env(safe-area-inset-left));
  }
  .wordmark {
    display: inline-flex;
    align-items: center;
    min-height: var(--target-min);
    color: var(--color-text);
    font-size: var(--font-size-xl);
    font-weight: var(--font-weight-strong);
    letter-spacing: -0.02em;
    text-decoration: none;
    border-radius: var(--radius-sm);
  }
  .accent {
    color: var(--color-accent-text);
  }
  .status {
    min-width: 0;
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
    text-align: end;
  }
</style>
