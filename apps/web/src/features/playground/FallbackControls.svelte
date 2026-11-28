<script lang="ts">
  // Fallback_Controls for the Active_Effect (Requirements 11.1-11.6).
  // Presentational: availability comes from `describeFallbackControls`
  // (fallbackAvailability.ts) and every activation goes to `onactivate`, which
  // submits through the same Action_Reducer as gestures (Requirement 11.7).
  //
  // Disabled pattern: unavailable controls use `aria-disabled="true"` instead
  // of the native `disabled` attribute. A natively disabled button leaves the
  // tab order, so keyboard and screen reader users could not reach the button
  // to hear why it is unavailable, and a button that becomes unavailable after
  // activation (for example "Summon fireball") would drop keyboard focus. With
  // `aria-disabled` the button stays focusable, is announced as dimmed, and its
  // `aria-describedby` points at the visible reason. The click handler ignores
  // activation while unavailable, and the orchestrator rejects it as well.
  import type { FallbackControlId, FallbackControlView } from './fallbackAvailability';

  interface Props {
    controls: readonly FallbackControlView[];
    /** Explicit reducer state line, for example "Fireball: charging. Shield: lowered." */
    stateLine: string;
    onactivate: (id: FallbackControlId) => void;
  }

  let { controls, stateLine, onactivate }: Props = $props();

  /** One shared reason when every control is unavailable for the same reason (camera off, loop error). */
  const sharedReason = $derived.by(() => {
    const first = controls[0];
    if (!first || first.enabled) return null;
    return controls.every((c) => !c.enabled && c.reason === first.reason) ? first.reason : null;
  });

  const reasonId = (id: FallbackControlId): string => `fallback-reason-${id.replace('.', '-')}`;

  function activate(control: FallbackControlView): void {
    if (!control.enabled) return;
    onactivate(control.id);
  }
</script>

<section class="fallback panel" aria-labelledby="fallback-heading">
  <h2 id="fallback-heading">Controls</h2>
  <p class="state" role="status" aria-live="polite" aria-atomic="true" data-testid="effect-state">{stateLine}</p>
  {#if sharedReason !== null}
    <p class="reason shared" id="fallback-reason-shared">{sharedReason}</p>
  {/if}
  <ul class="buttons">
    {#each controls as control (control.id)}
      <li>
        <button
          type="button"
          aria-disabled={control.enabled ? undefined : 'true'}
          aria-describedby={control.enabled
            ? undefined
            : sharedReason !== null
              ? 'fallback-reason-shared'
              : reasonId(control.id)}
          data-control={control.id}
          onclick={() => activate(control)}
        >
          {control.label}
        </button>
        {#if !control.enabled && sharedReason === null}
          <span class="reason" id={reasonId(control.id)}>{control.reason}</span>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
  .panel {
    display: grid;
    gap: 0.75rem;
    align-content: start;
    padding: 1rem;
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
  }

  h2 {
    margin: 0;
    font-size: var(--font-size-lg);
  }

  .state,
  .reason {
    margin: 0;
    color: var(--color-text-muted);
    line-height: 1.4;
  }

  .state {
    font-weight: 600;
    color: var(--color-text);
  }

  .buttons {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  li {
    display: grid;
    gap: 0.25rem;
    align-content: start;
  }

  .reason:not(.shared) {
    font-size: var(--font-size-sm);
  }

  /* Touch target of at least 44 x 44 CSS px (Requirement 11.6). */
  button {
    min-width: var(--target-min);
    min-height: var(--target-min);
    width: 100%;
    padding: 0.5rem 1rem;
    box-sizing: border-box;
    font: inherit;
    color: var(--color-text);
    background: transparent;
    border: 1px solid var(--color-accent);
    border-radius: var(--radius-md);
    cursor: pointer;
    touch-action: manipulation;
  }

  button:hover:not([aria-disabled='true']) {
    background: var(--color-selected);
  }

  button[aria-disabled='true'] {
    border-color: var(--color-border);
    color: var(--color-text-muted);
    cursor: not-allowed;
    border-style: dashed;
  }

  button:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
</style>
