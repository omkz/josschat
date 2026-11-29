/**
 * Fallback cleanup for the M2 e2e temp directory (database and WAL files).
 * `startApi.ts` normally deletes it when the API webServer stops; this covers
 * runs where that server did not get to clean up.
 */
import { rmSync } from 'node:fs';

export default function globalTeardown(): void {
  const dir = process.env['JOSSCHAT_E2E_TMP_DIR'];
  if (dir) rmSync(dir, { recursive: true, force: true });
}
