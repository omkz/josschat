<script lang="ts">
  // Manual Quality_Tier override with return to automatic mode (Requirement
  // 13.7). A native <select> with a visible label: keyboard operable and
  // named by its label. The value is a one-way mirror of the orchestrator
  // snapshot; selecting only calls `onSelect`.
  import { tick } from 'svelte';
  import { QUALITY_TIERS } from '../../../engines/quality/qualityController';
  import type { QualitySelection } from '../orchestrator';
  import { QUALITY_SELECTION_HINT, QUALITY_SELECTION_LABEL, QUALITY_SELECTION_OPTIONS } from './qualitySelection';

  interface Props {
    /** Current selection from the snapshot. */
    value: QualitySelection;
    onSelect: (selection: QualitySelection) => void;
  }

  let { value, onSelect }: Props = $props();

  let selectEl = $state<HTMLSelectElement | null>(null);
  const id = 'quality-selection';

  function isSelection(raw: string): raw is QualitySelection {
    return raw === 'auto' || QUALITY_TIERS.some((tier) => tier.name === raw);
  }

  async function onChange(event: Event & { currentTarget: HTMLSelectElement }): Promise<void> {
    const raw = event.currentTarget.value;
    if (isSelection(raw)) onSelect(raw);
    // If the selection was not applied (for example after dispose) the
    // snapshot does not change; restore the real value.
    await tick();
    if (selectEl && selectEl.value !== value) selectEl.value = value;
  }
</script>

<div class="quality-selector">
  <label for={id}>{QUALITY_SELECTION_LABEL}</label>
  <select bind:this={selectEl} {id} aria-describedby="{id}-hint" onchange={onChange}>
    {#each QUALITY_SELECTION_OPTIONS as option (option.value)}
      <option value={option.value} selected={option.value === value}>{option.label}</option>
    {/each}
  </select>
  <p id="{id}-hint" class="hint">{QUALITY_SELECTION_HINT}</p>
</div>

<style>
  .quality-selector {
    display: grid;
    gap: var(--space-1);
  }
  label {
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-strong);
    color: var(--color-text);
  }
  select {
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-3);
    font: inherit;
    color: var(--color-text);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    cursor: pointer;
    touch-action: manipulation;
  }
  select:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
  .hint {
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--color-text-muted);
    line-height: var(--line-height-body);
  }
</style>
