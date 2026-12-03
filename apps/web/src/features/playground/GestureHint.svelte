<script lang="ts">
  // Gesture hint for the Active_Effect (Requirement 7.4): each gesture and the
  // Fallback_Control that does the same thing. Presentational: rows come from
  // `describeGestureHint` (gestureHint.ts).
  import type { ActiveEffectId } from './effects';
  import { describeGestureHint, GESTURE_HINT_NOTE } from './gestureHint';

  interface Props {
    effect: ActiveEffectId;
  }

  let { effect }: Props = $props();

  const rows = $derived(describeGestureHint(effect));
</script>

<section class="hint panel" aria-labelledby="gesture-hint-heading">
  <h2 id="gesture-hint-heading">Gestures</h2>
  <table aria-labelledby="gesture-hint-heading" aria-describedby="gesture-hint-note">
    <thead>
      <tr>
        <th scope="col">Gesture</th>
        <th scope="col">Does</th>
        <th scope="col">Control</th>
      </tr>
    </thead>
    <tbody>
      {#each rows as row (row.fallbackControl)}
        <tr>
          <th scope="row" class:control-only={!row.gestureDriven}>
            {row.gesture}{#if row.provisional}<span class="provisional"> (provisional)</span>{/if}
          </th>
          <td>{row.action}</td>
          <td class="control">{row.fallbackControl}</td>
        </tr>
      {/each}
    </tbody>
  </table>
  <p class="note" id="gesture-hint-note">{GESTURE_HINT_NOTE}</p>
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

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--font-size-sm);
    line-height: 1.4;
  }

  th,
  td {
    padding: 0.375rem 0.5rem 0.375rem 0;
    text-align: left;
    vertical-align: top;
    overflow-wrap: anywhere;
  }

  thead th {
    color: var(--color-text-muted);
    font-weight: 600;
    border-bottom: 1px solid var(--color-border);
  }

  tbody tr + tr > * {
    border-top: 1px solid var(--color-selected);
  }

  tbody th {
    font-weight: 600;
    color: var(--color-text);
  }

  .control-only,
  .provisional,
  td {
    color: var(--color-text-muted);
  }

  .control-only,
  .provisional {
    font-weight: 400;
    font-style: italic;
  }

  td.control {
    color: var(--color-accent-text);
  }

  .note {
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--color-text-muted);
  }
</style>
