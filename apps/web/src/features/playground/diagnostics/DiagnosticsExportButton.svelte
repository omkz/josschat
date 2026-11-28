<script lang="ts">
  // Diagnostics JSON export control (Requirement 12.5). Reads the snapshot and
  // the Quality_Tier history only on activation, then saves the file locally.
  import type { DiagnosticsSnapshot, QualityTierHistoryEntry } from '../../../engines/diagnostics/diagnosticsCollector';
  import { buildDiagnosticsExport, diagnosticsExportFilename, serializeDiagnosticsExport } from './diagnosticsExport';
  import { browserDownloadEnvironment, downloadTextFile } from './downloadFile';

  interface Props {
    read: () => DiagnosticsSnapshot | null;
    readHistory: () => readonly QualityTierHistoryEntry[];
  }

  let { read, readHistory }: Props = $props();

  let message = $state('');

  function exportJson(): void {
    const snapshot = read();
    if (snapshot === null) {
      message = 'Nothing to export: diagnostics are not available.';
      return;
    }
    const now = new Date();
    const filename = diagnosticsExportFilename(now);
    try {
      const data = buildDiagnosticsExport(snapshot, readHistory(), { userAgent: navigator.userAgent, now });
      downloadTextFile(filename, serializeDiagnosticsExport(data), 'application/json', browserDownloadEnvironment());
      message = `Saved ${filename} to this device.`;
    } catch {
      message = 'The diagnostics file could not be saved.';
    }
  }
</script>

<button type="button" onclick={exportJson}>Export JSON</button>
<p class="message" role="status">{message}</p>

<style>
  button {
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-3);
    font: inherit;
    color: var(--color-text);
    background: transparent;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    cursor: pointer;
    touch-action: manipulation;
  }
  button:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
  .message {
    flex-basis: 100%;
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--color-text-muted);
    overflow-wrap: anywhere;
  }
</style>
