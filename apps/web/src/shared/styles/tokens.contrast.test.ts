/**
 * Computes WCAG 2.x contrast for the colour pairs the components actually use
 * (Requirement 14.9: 4.5:1 text, 3:1 non-text control boundaries, focus ring
 * and state indicators). Values are parsed from tokens.css, so the check
 * follows the real tokens. Computed figures, not visual measurements; native
 * radio rendering and browser anti-aliasing are not covered.
 */
import { describe, expect, it } from "vitest";
import tokensCss from "./tokens.css?raw";

type Rgb = readonly [number, number, number];
interface Rgba {
  readonly rgb: Rgb;
  readonly alpha: number;
}

function readToken(name: string): string {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(tokensCss);
  if (!match?.[1]) throw new Error(`Token --${name} not found in tokens.css`);
  return match[1].trim();
}

/** Parses `#rgb`, `#rrggbb` or `rgb(r g b / a)` (the only forms tokens.css uses). */
function parseColour(value: string): Rgba {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
    const channel = (i: number): number => parseInt(full.slice(i * 2, i * 2 + 2), 16);
    return { rgb: [channel(0), channel(1), channel(2)], alpha: 1 };
  }
  const rgb = /rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*(?:\/\s*([\d.]+))?\s*\)/.exec(value);
  if (rgb) {
    return { rgb: [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])], alpha: rgb[4] === undefined ? 1 : Number(rgb[4]) };
  }
  throw new Error(`Unsupported colour "${value}"`);
}

function opaque(name: string): Rgb {
  const colour = parseColour(readToken(name));
  if (colour.alpha !== 1) throw new Error(`--${name} is translucent; blend it first`);
  return colour.rgb;
}

/** Source-over blend of a translucent colour onto an opaque backdrop, in sRGB (as browsers composite). */
function blend(top: Rgba, backdrop: Rgb): Rgb {
  const mix = (i: 0 | 1 | 2): number => Math.round(top.rgb[i] * top.alpha + backdrop[i] * (1 - top.alpha));
  return [mix(0), mix(1), mix(2)];
}

function luminance([r, g, b]: Rgb): number {
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Approximates filter: brightness(k) on an opaque colour (per-channel multiply, clamped). */
function brighten(c: Rgb, k: number): Rgb {
  const m = (v: number): number => Math.min(255, Math.round(v * k));
  return [m(c[0]), m(c[1]), m(c[2])];
}

const bg = opaque("color-bg");
const surface = opaque("color-surface");
const backdrop = opaque("color-preview-backdrop");
const accent = opaque("color-accent");
const accentText = opaque("color-accent-text");
const accentFill = opaque("color-accent-fill");
// --color-selected: selected effect option and hovered fallback button, over a panel.
const selected = blend(parseColour(readToken("color-selected")), surface);
// Brightest point of --glow-page, behind the header link and the landing page.
const glowStop = /rgb\([^)]*\)/.exec(readToken("glow-page"))?.[0];
if (!glowStop) throw new Error("--glow-page has no rgb() stop");
const glowPeak = blend(parseColour(glowStop), bg);

const text = opaque("color-text");
const muted = opaque("color-text-muted");
const border = opaque("color-border");
const onAccent = opaque("color-on-accent");
const ok = opaque("color-ok");
const pending = opaque("color-pending");
const error = opaque("color-error");
// --focus-ring-color is var(--color-text); asserted below so the pairs stay meaningful.
const focusRing = text;

type Pair = readonly [label: string, foreground: Rgb, background: Rgb];

const TEXT_PAIRS: readonly Pair[] = [
  ["text on bg", text, bg],
  ["text on surface", text, surface],
  ["text on selected", text, selected],
  ["text on glow peak", text, glowPeak],
  ["muted on bg", muted, bg],
  ["muted on surface (descriptions, disabled controls)", muted, surface],
  ["muted on selected", muted, selected],
  ["muted on glow peak", muted, glowPeak],
  ["muted on preview backdrop (placeholder)", muted, backdrop],
  ["accent text on bg (links)", accentText, bg],
  ["accent text on glow peak (header link)", accentText, glowPeak],
  ["accent text on surface (gesture hint control column)", accentText, surface],
  ["on-accent on accent fill (primary button)", onAccent, accentFill],
  ["on-accent on accent fill, hover (brightness 1.08)", onAccent, brighten(accentFill, 1.08)],
  ["ok on surface", ok, surface],
  ["pending on surface", pending, surface],
  ["pending on bg (paused badge)", pending, bg],
  ["error on surface (alerts)", error, surface],
];

const NON_TEXT_PAIRS: readonly Pair[] = [
  ["border on bg", border, bg],
  ["border on surface (buttons, options, panels)", border, surface],
  ["border on glow peak", border, glowPeak],
  ["border on preview backdrop (preview frame)", border, backdrop],
  ["accent on surface (selected option, fallback buttons, status focus ring)", accent, surface],
  ["accent on selected", accent, selected],
  ["accent on bg (accent borders)", accent, bg],
  ["accent on glow peak (accent borders)", accent, glowPeak],
  ["accent fill on bg (primary button boundary)", accentFill, bg],
  ["muted tone on surface (status bar, dot)", muted, surface],
  ["ok tone on surface", ok, surface],
  ["pending tone on surface (notice border)", pending, surface],
  ["error tone on surface (alert border)", error, surface],
  // The 2px outline-offset gap shows the surrounding background, so the ring's
  // adjacent colour is that background, never the control fill.
  ["focus ring on bg", focusRing, bg],
  ["focus ring on surface", focusRing, surface],
  ["focus ring on selected (radio inside the selected option)", focusRing, selected],
  ["focus ring on glow peak", focusRing, glowPeak],
];

describe("design token contrast (Requirement 14.9)", () => {
  it("uses the text colour for the focus ring", () => {
    expect(readToken("focus-ring-color")).toBe("var(--color-text)");
  });

  it.each(TEXT_PAIRS)("%s meets 4.5:1", (_label, fg, back) => {
    expect(contrast(fg, back)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(NON_TEXT_PAIRS)("%s meets 3:1", (_label, fg, back) => {
    expect(contrast(fg, back)).toBeGreaterThanOrEqual(3);
  });

  it("computes known reference ratios", () => {
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrast([119, 119, 119], [255, 255, 255])).toBeCloseTo(4.48, 2);
  });
});
