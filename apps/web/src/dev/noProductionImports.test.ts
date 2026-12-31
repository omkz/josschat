import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * M4.3 design "Benchmark_Runner": the dev-only benchmark tools stay out of
 * the production bundle. The only reference from app code to `src/dev/` is
 * the dynamic import in `features/playground/browserSession.ts`, behind a
 * `DEV` and `MODE === "development"` guard that Vite removes from production
 * builds (`MODE` is "production" there even when `NODE_ENV` is not). The
 * built-bundle check lives in `e2e/perf/devBoundary.spec.ts`.
 */
const webRoot = fileURLToPath(new URL("../../", import.meta.url));
const srcRoot = join(webRoot, "src");
const devRoot = join(srcRoot, "dev");
const GUARDED_LOADER = "src/features/playground/browserSession.ts";

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === devRoot ? [] : listSourceFiles(path);
    return /\.(ts|svelte|js)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe("dev benchmark isolation", () => {
  it("only the guarded loader references src/dev", () => {
    const referencing = listSourceFiles(srcRoot)
      .filter((file) => /["'](?:\.\.\/)+dev\//.test(readFileSync(file, "utf8")))
      .map((file) => relative(webRoot, file));
    expect(referencing).toEqual([GUARDED_LOADER]);
  });

  it("the loader imports the tools dynamically, once, inside the DEV guard", () => {
    const source = readFileSync(join(webRoot, GUARDED_LOADER), "utf8");
    const references = source.match(/["'](?:\.\.\/)+dev\/[^"']*["']/g) ?? [];
    expect(references).toEqual(["'../../dev/benchmark/install'"]);
    expect(source).not.toMatch(/^\s*import\s[^(]*dev\/benchmark/m);
    const guard = source.indexOf("if (import.meta.env.DEV && import.meta.env.MODE === 'development')");
    const load = source.indexOf("import('../../dev/benchmark/install')");
    expect(guard).toBeGreaterThan(-1);
    expect(load).toBeGreaterThan(guard);
  });

  it("neither index.html nor the Vite config names src/dev as an input", () => {
    for (const file of ["index.html", "vite.config.ts"]) {
      expect(readFileSync(join(webRoot, file), "utf8"), file).not.toMatch(/src\/dev/);
    }
  });
});
