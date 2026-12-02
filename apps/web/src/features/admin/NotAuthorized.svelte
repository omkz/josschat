<!-- Shown to a signed-in Tester at `/admin`. Makes no Admin_API call (R8.4). -->
<script lang="ts">
  import BrandHeader from '../../shared/components/BrandHeader.svelte';
  import { VIEW_PATHS } from '../../view';
</script>

<BrandHeader />
<main>
  <h1>Not authorized</h1>
  <p>This page is for administrators only.</p>
  <a href={VIEW_PATHS.home}>Back to JossChat</a>
</main>
