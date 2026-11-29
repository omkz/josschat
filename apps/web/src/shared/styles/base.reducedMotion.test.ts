/**
 * Reduced_Motion for decorative UI animation (Requirement 14.6). Reads the
 * real base.css and component stylesheets as text. This checks the rules,
 * not how a browser applies them; the browser check is in the manual test
 * plan. Effect motion is covered by the Effect visual tests.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Read from disk: vitest's `css.include` only processes tokens.css, so a `?raw` import of base.css is empty.
const baseCss = readFileSync(new URL("./base.css", import.meta.url), "utf8");

const componentSources = import.meta.glob<string>("../../**/*.svelte", { query: "?raw", import: "default", eager: true });

/** Body of the first `@media (prefers-reduced-motion: reduce)` block, braces balanced. */
function reducedMotionBlock(css: string): string {
  const start = css.indexOf("@media (prefers-reduced-motion: reduce)");
  if (start < 0) return "";
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}" && --depth === 0) return css.slice(open + 1, i);
  }
  return "";
}

describe("Reduced_Motion UI rule (14.6)", () => {
  it("cuts every animation and transition to a near-zero duration on all elements and pseudo-elements", () => {
    const block = reducedMotionBlock(baseCss);
    expect(block).toMatch(/\*,\s*\*::before,\s*\*::after\s*\{/);
    for (const declaration of [
      /animation-duration:\s*0\.01ms\s*!important/,
      /animation-delay:\s*0s\s*!important/,
      /animation-iteration-count:\s*1\s*!important/,
      /transition-duration:\s*0\.01ms\s*!important/,
      /transition-delay:\s*0s\s*!important/,
      /scroll-behavior:\s*auto\s*!important/,
    ]) {
      expect(block).toMatch(declaration);
    }
  });

  it("is not overridden by an !important animation or transition in a component", () => {
    const sources = Object.entries(componentSources);
    expect(sources.length).toBeGreaterThan(0);
    for (const [path, source] of sources) {
      expect(source, path).not.toMatch(/(animation|transition)[\w-]*\s*:[^;]*!important/);
    }
  });
});
