<script lang="ts">
  // Effect picker (M1 Requirements 7.2, 7.3, 7.6), shared by the guest
  // Playground and the Lobby_Chat_View. Presentational: `checked` is a one-way
  // mirror of `activeEffect` and every change goes to `onselect`.
  import { tick } from 'svelte';
  import { EFFECT_DEFINITIONS, EFFECT_IDS, type ActiveEffectId } from './effects';

  interface Props {
    /** Active_Effect from the orchestrator snapshot. */
    activeEffect: ActiveEffectId;
    onselect: (effect: ActiveEffectId) => void;
    /** Offered effects in order. Defaults to the Playground list; the Home_View passes `HOME_EFFECT_IDS`. */
    ids?: readonly ActiveEffectId[];
  }

  let { activeEffect, onselect, ids = EFFECT_IDS }: Props = $props();

  let pickerEl = $state<HTMLFieldSetElement | null>(null);

  function select(effect: ActiveEffectId): void {
    onselect(effect);
    void syncPicker();
  }

  /**
   * If a selection is not applied (session disposed), the snapshot does not
   * change and Svelte would leave the user's click checked, so restore the
   * radios to the real Active_Effect.
   */
  async function syncPicker(): Promise<void> {
    await tick();
    for (const input of pickerEl?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? []) {
      input.checked = input.value === activeEffect;
    }
  }
</script>

<!-- Native radio group: Tab reaches the group, arrow keys move and select (Requirement 7.6). -->
<fieldset class="effect-picker" bind:this={pickerEl}>
  <legend class="visually-hidden">Choose one effect</legend>
  {#each ids as id (id)}
    {@const effect = EFFECT_DEFINITIONS[id]}
    <label class="effect-option">
      <input
        type="radio"
        name="active-effect"
        value={id}
        checked={activeEffect === id}
        aria-labelledby="effect-label-{id}"
        aria-describedby="effect-description-{id}"
        onchange={() => select(id)}
      />
      <!-- Name from the label only; the description is the accessible description, not part of the name. -->
      <span class="effect-text">
        <span class="effect-label" id="effect-label-{id}">{effect.label}</span>
        <span class="effect-description" id="effect-description-{id}">{effect.description}</span>
      </span>
    </label>
  {/each}
</fieldset>

<style>
  .effect-picker {
    display: grid;
    gap: var(--space-2);
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }

  .effect-option {
    display: flex;
    align-items: flex-start;
    gap: var(--space-3);
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    cursor: pointer;
  }

  .effect-option:has(input:checked) {
    border-color: var(--color-accent);
    background: var(--color-selected);
  }

  /*
   * Token-styled radio (Requirement 14.9) instead of the browser default, so
   * the boundary colour is a known token: --color-border on --color-surface
   * when unchecked, --color-accent on --color-selected when checked. Still a
   * native radio input, so keyboard behaviour and semantics are unchanged.
   */
  .effect-option input {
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

  .effect-option input::before {
    content: '';
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--color-accent);
    transform: scale(0);
  }

  .effect-option input:checked {
    border-color: var(--color-accent);
  }

  .effect-option input:checked::before {
    transform: scale(1);
  }

  /*
   * Focus ring on the whole option card, which is the visible click target;
   * the 2px offset gap shows the panel surface. Fallback ring on the radio
   * itself where :has() is unsupported.
   */
  .effect-option input:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  @supports selector(:has(*)) {
    .effect-option:has(input:focus-visible) {
      outline: var(--focus-ring-width) solid var(--focus-ring-color);
      outline-offset: var(--focus-ring-offset);
    }

    .effect-option input:focus-visible {
      outline: none;
    }
  }

  /* Forced colours (Windows High Contrast): use the system radio, which follows the user's palette. */
  @media (forced-colors: active) {
    .effect-option input {
      appearance: auto;
      border: 0;
    }

    .effect-option input::before {
      content: none;
    }
  }

  .effect-text {
    display: grid;
    gap: 0.15rem;
  }

  .effect-label {
    font-weight: var(--font-weight-strong);
  }

  .effect-description {
    color: var(--color-text-muted);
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
