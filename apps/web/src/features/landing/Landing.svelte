<script lang="ts">
  import { VIEW_PATHS } from '../../view';
</script>

<main class="landing">
  <h1>JossChat</h1>
  <p>Turn your camera into a local AR playground. Nothing leaves your device.</p>
  <a class="cta" href={VIEW_PATHS.playground}>Open the playground</a>
</main>

<style>
  .landing {
    width: 100%;
    max-width: 40rem;
    min-height: 100vh;
    min-height: 100dvh;
    margin-inline: auto;
    padding: var(--space-6) var(--space-4);
    display: grid;
    align-content: center;
    justify-items: start;
    gap: var(--space-4);
  }

  h1 {
    font-size: var(--font-size-display);
    letter-spacing: 0.01em;
  }

  p {
    color: var(--color-text-muted);
  }

  .cta {
    display: inline-flex;
    align-items: center;
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius-md);
    background: var(--color-accent);
    color: var(--color-on-accent);
    font-weight: var(--font-weight-strong);
    text-decoration: none;
  }
</style>
