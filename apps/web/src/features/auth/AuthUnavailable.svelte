<!-- Shown on /chat when the session state cannot be read (network error or unexpected response). -->
<script lang="ts">
  import { VIEW_PATHS } from '../../view';

  function retry(): void {
    window.location.reload();
  }
</script>

<main class="unavailable">
  <h1>Chat is unavailable</h1>
  <p role="alert">JossChat could not reach the server. Check your connection and try again.</p>
  <button type="button" onclick={retry}>Try again</button>
  <a href={VIEW_PATHS.playground}>Open the playground</a>
</main>

<style>
  .unavailable {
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

  p {
    color: var(--color-text-muted);
  }

  button {
    min-height: var(--target-min);
    min-width: var(--target-min);
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius-md);
    background: var(--color-accent);
    color: var(--color-on-accent);
    font-weight: var(--font-weight-strong);
  }
</style>
