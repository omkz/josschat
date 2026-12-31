<script lang="ts">
  // Filter_Picker (M5.1 Requirement 3), shared by the guest Playground and the
  // Home_View Settings. Presentational: `checked` mirrors `faceFilter` and every
  // change goes to `onselect`. Native radios: Tab reaches the group, arrow keys
  // move and select.
  import { tick } from 'svelte';
  import {
    FACE_FILTER_DEFINITIONS,
    FACE_FILTER_IDS,
    FACE_FILTER_TEXT,
    type FaceFilterId,
    type FaceFilterStatus,
  } from './faceFilters';

  interface Props {
    faceFilter: FaceFilterId;
    status: FaceFilterStatus;
    onselect: (filter: FaceFilterId) => void;
    onretry: () => void;
  }

  let { faceFilter, status, onselect, onretry }: Props = $props();
  let pickerEl = $state<HTMLFieldSetElement | null>(null);

  function select(filter: FaceFilterId): void {
    onselect(filter);
    void syncPicker();
  }

  /** Restores the radios to the real selection when a change was not applied. */
  async function syncPicker(): Promise<void> {
    await tick();
    for (const input of pickerEl?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? []) {
      input.checked = input.value === faceFilter;
    }
  }
</script>

<fieldset class="filter-picker" bind:this={pickerEl} aria-describedby={status ? 'face-filter-status' : undefined}>
  <legend class="visually-hidden">Choose a face filter</legend>
  {#each FACE_FILTER_IDS as id (id)}
    {@const filter = FACE_FILTER_DEFINITIONS[id]}
    <label class="filter-option">
      <input
        type="radio"
        name="face-filter"
        value={id}
        checked={faceFilter === id}
        aria-labelledby="face-filter-label-{id}"
        aria-describedby="face-filter-description-{id}"
        onchange={() => select(id)}
      />
      <span class="filter-text">
        <span class="filter-label" id="face-filter-label-{id}">{filter.label}</span>
        <span class="filter-description" id="face-filter-description-{id}">{filter.description}</span>
      </span>
    </label>
  {/each}
</fieldset>
{#if status}
  <p
    class="filter-status"
    class:alert={status.kind === 'error'}
    id="face-filter-status"
    data-testid="face-filter-status"
    role={status.kind === 'error' ? 'alert' : 'status'}
  >
    {status.text}
  </p>
  {#if status.kind === 'error'}
    <button type="button" class="filter-retry" onclick={onretry}>{FACE_FILTER_TEXT.RETRY}</button>
  {/if}
{/if}

<style>
  .filter-picker {
    display: grid;
    gap: var(--space-2);
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }
  .filter-option {
    display: flex;
    align-items: flex-start;
    gap: var(--space-3);
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    cursor: pointer;
  }
  .filter-option:has(input:checked) {
    border-color: var(--color-accent);
    background: var(--color-selected);
  }
  .filter-option input {
    appearance: none;
    display: grid;
    place-content: center;
    width: 1.25rem;
    height: 1.25rem;
    margin: 0.1rem 0 0;
    flex: none;
    border: 2px solid var(--color-border);
    border-radius: 50%;
    background: transparent;
    cursor: pointer;
  }
  .filter-option input::before {
    content: '';
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--color-accent);
    transform: scale(0);
  }
  .filter-option input:checked {
    border-color: var(--color-accent);
  }
  .filter-option input:checked::before {
    transform: scale(1);
  }
  .filter-option input:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
  @supports selector(:has(*)) {
    .filter-option:has(input:focus-visible) {
      outline: var(--focus-ring-width) solid var(--focus-ring-color);
      outline-offset: var(--focus-ring-offset);
    }
    .filter-option input:focus-visible {
      outline: none;
    }
  }
  @media (forced-colors: active) {
    .filter-option input {
      appearance: auto;
      border: 0;
    }
    .filter-option input::before {
      content: none;
    }
  }
  .filter-text {
    display: grid;
    gap: 0.15rem;
  }
  .filter-label {
    font-weight: var(--font-weight-strong);
  }
  .filter-description,
  .filter-status {
    color: var(--color-text-muted);
  }
  .filter-status {
    margin: var(--space-2) 0 0;
  }
  .filter-status.alert {
    color: var(--color-error);
  }
  .filter-retry {
    margin-top: var(--space-2);
    min-height: var(--target-min);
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
