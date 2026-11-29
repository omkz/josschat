import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Requirement 16.5: spike code stays out of the production bundle. The build
 * entry is `index.html` -> `src/main.ts`, so no file outside `src/spikes/`
 * may import from it, and neither `index.html` nor the Vite config may name
 * it as an input.
 */
const webRoot = fileURLToPath(new URL("../../", import.meta.url));
const srcRoot = join(webRoot, "src");
const spikesRoot = join(srcRoot, "spikes");

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === spikesRoot ? [] : listSourceFiles(path);
    return /\.(ts|svelte|js)$/.test(entry.name) ? [path] : [];
  });
}

describe("spike isolation", () => {
  it("no production source file references src/spikes", () => {
    const offenders = listSourceFiles(srcRoot)
      .filter((file) => /spikes\//.test(readFileSync(file, "utf8")))
      .map((file) => relative(webRoot, file));
    expect(offenders).toEqual([]);
  });

  it("the production HTML entry and Vite config do not reference the spike", () => {
    expect(readFileSync(join(webRoot, "index.html"), "utf8")).not.toMatch(/spikes/);
    expect(readFileSync(join(webRoot, "vite.config.ts"), "utf8")).not.toMatch(/spikes/);
  });
});
