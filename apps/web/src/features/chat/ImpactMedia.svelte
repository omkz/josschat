<script lang="ts">
  import type { Snippet } from 'svelte';

  let { children }: { children: Snippet } = $props();
</script>

<!-- The panel clips this layer. Keep mirroring on the child and controls outside. -->
<div data-impact-media>
  {@render children()}
</div>

<style>
  div {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
</style>
