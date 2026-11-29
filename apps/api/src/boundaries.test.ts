/**
 * Import boundary checks (R1.6, structure.md):
 * - `packages/shared` imports nothing from `apps/`.
 * - `apps/web/src/engines/` imports no Svelte or UI module.
 *
 * The test reads source files with `fs` and inspects their module specifiers,
 * so it needs no bundler and covers static, re-export, side-effect and dynamic imports.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SHARED_SRC = join(REPO_ROOT, 'packages/shared/src');
const ENGINES_SRC = join(REPO_ROOT, 'apps/web/src/engines');
const SOURCE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.svelte']);

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') files.push(...listSourceFiles(path));
    } else if (SOURCE_EXTENSIONS.has(extname(entry.name))) {
      files.push(path);
    }
  }
  return files;
}

/** Strips comments so documentation that mentions a module does not count as an import. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

const SPECIFIER_PATTERN = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;

function extractSpecifiers(source: string): string[] {
  return [...stripComments(source).matchAll(SPECIFIER_PATTERN)].map((match) => match[2] ?? '');
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel));
}

interface Violation {
  readonly file: string;
  readonly specifier: string;
}

function findViolations(root: string, isForbidden: (specifier: string, file: string) => boolean): Violation[] {
  const violations: Violation[] = [];
  for (const file of listSourceFiles(root)) {
    for (const specifier of extractSpecifiers(readFileSync(file, 'utf8'))) {
      if (isForbidden(specifier, file)) violations.push({ file: relative(REPO_ROOT, file), specifier });
    }
  }
  return violations;
}

const isRelative = (specifier: string): boolean => specifier.startsWith('.') || specifier.startsWith('/');

function sharedImportIsForbidden(specifier: string, file: string): boolean {
  if (isRelative(specifier)) return !isInside(resolve(dirname(file), specifier), SHARED_SRC);
  // Bare specifiers: workspace app packages or any path into `apps/`.
  return /^@josschat\/(?:web|api)(?:\/|$)/.test(specifier) || /(?:^|\/)apps\//.test(specifier);
}

const UI_BARE_SPECIFIER = /^(?:svelte|@sveltejs\/[^/]+|svelte-[^/]+)(?:\/|$)/;
const UI_FILE_EXTENSION = /\.(?:svelte|css|scss|sass|less|html)(?:\?.*)?$/;

function engineImportIsForbidden(specifier: string, file: string): boolean {
  if (UI_FILE_EXTENSION.test(specifier)) return true;
  // Relative imports must stay inside `engines/` (no `features/`, `App.svelte`, `main.ts`, `shared/` UI).
  if (isRelative(specifier)) return !isInside(resolve(dirname(file), specifier), ENGINES_SRC);
  if (UI_BARE_SPECIFIER.test(specifier)) return true;
  // Path aliases into the app (e.g. `@/features/...`, `src/features/...`).
  return /(?:^|\/)(?:features|App)(?:\/|$|\.)/.test(specifier) || specifier.startsWith('@/');
}

describe('import specifier extraction', () => {
  it('finds static, re-export, side-effect and dynamic imports and ignores comments', () => {
    const source = [
      "import { a } from './a';",
      "import type { B } from \"../b\";",
      "export * from './c';",
      "import './side-effect.css';",
      "const d = await import('svelte/store');",
      '// import { e } from "commented-out";',
      '/* import { f } from "block-comment"; */',
      "const url = 'https://example.com/x';",
    ].join('\n');
    expect(extractSpecifiers(source)).toEqual(['./a', '../b', './c', './side-effect.css', 'svelte/store']);
  });

  it('flags Svelte and UI imports from an engine file', () => {
    const file = join(ENGINES_SRC, 'render', 'renderEngine.ts');
    for (const specifier of ['svelte', 'svelte/store', '../../features/playground/Playground.svelte', '../../App', '../../shared/styles/app.css', './Overlay.svelte']) {
      expect(engineImportIsForbidden(specifier, file), specifier).toBe(true);
    }
    for (const specifier of ['three', '@mediapipe/tasks-vision', '../shared/request-token', './coordinates']) {
      expect(engineImportIsForbidden(specifier, file), specifier).toBe(false);
    }
  });

  it('flags app imports from a shared package file', () => {
    const file = join(SHARED_SRC, 'signaling.ts');
    for (const specifier of ['../../../apps/api/src/app', '@josschat/web', '@josschat/api/src/app']) {
      expect(sharedImportIsForbidden(specifier, file), specifier).toBe(true);
    }
    for (const specifier of ['zod', './constants', './testing/arbitraries']) {
      expect(sharedImportIsForbidden(specifier, file), specifier).toBe(false);
    }
  });
});

describe('import boundaries (R1.6)', () => {
  it('packages/shared imports nothing from apps/', () => {
    expect(listSourceFiles(SHARED_SRC).length).toBeGreaterThan(0);
    expect(findViolations(SHARED_SRC, sharedImportIsForbidden)).toEqual([]);
  });

  it('apps/web/src/engines contains no Svelte component files', () => {
    const svelteFiles = listSourceFiles(ENGINES_SRC).filter((file) => file.endsWith('.svelte'));
    expect(svelteFiles.map((file) => relative(REPO_ROOT, file))).toEqual([]);
  });

  it('apps/web/src/engines imports no Svelte or UI module', () => {
    expect(listSourceFiles(ENGINES_SRC).length).toBeGreaterThan(0);
    expect(findViolations(ENGINES_SRC, engineImportIsForbidden)).toEqual([]);
  });
});
