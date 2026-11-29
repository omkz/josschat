// @vitest-environment jsdom
/**
 * Playground accessibility in the mounted view (task 26.4, Requirements 7.6,
 * 14.7, 14.8).
 *
 * The real Playground component runs with its real engines. jsdom has no
 * camera, no WebGL and no `matchMedia`, so three browser APIs are replaced by
 * test-only mocks, each labelled MOCK below. Nothing in the app code is
 * mocked.
 *
 * The accessible-name helper implements only the parts of the accname
 * algorithm this view uses (aria-labelledby, aria-label, wrapping <label>,
 * text content without aria-hidden subtrees). It checks that names exist and
 * read as intended; it is not a screen-reader test. Focus-ring visibility,
 * arrow-key movement in the radio group and real announcements belong to the
 * browser checks (task 31.3) and the manual test plan.
 */
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import componentSource from "./Playground.svelte?raw";
import Playground from "./Playground.svelte";
import { describeCameraStatus } from "./cameraStatus";
import { EFFECT_DEFINITIONS, EFFECT_IDS } from "./effects";

/** Text of a node for an accessible name, skipping aria-hidden subtrees. */
function nameText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof Element) || node.getAttribute("aria-hidden") === "true") return "";
  return [...node.childNodes].map(nameText).join("");
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

function accessibleName(el: Element): string {
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    return squash(
      labelledBy
        .split(/\s+/)
        .map((id) => {
          const ref = document.getElementById(id);
          return ref ? nameText(ref) : "";
        })
        .join(" "),
    );
  }
  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel) return squash(ariaLabel);
  if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) {
    const label = (el.id ? document.querySelector(`label[for="${el.id}"]`) : null) ?? el.closest("label");
    return label ? squash(nameText(label)) : "";
  }
  return squash(nameText(el));
}

function describedBy(el: Element): string {
  const ids = el.getAttribute("aria-describedby");
  if (!ids) return "";
  return squash(ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "));
}

let target: HTMLElement;
let app: ReturnType<typeof mount> | null = null;
let userMedia: { resolve: (stream: MediaStream) => void; reject: (cause: unknown) => void } | null = null;
let mediaRequests = 0;

beforeEach(() => {
  // MOCK: jsdom has no matchMedia; report "no preference" for every query.
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  // MOCK: jsdom has no camera. getUserMedia returns a promise the test settles.
  mediaRequests = 0;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: () => {
        mediaRequests += 1;
        return new Promise<MediaStream>((resolve, reject) => {
          userMedia = { resolve, reject };
        });
      },
    },
  });
  // MOCK: jsdom does not report a secure context; the dev server on localhost is one.
  Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: true });

  target = document.createElement("div");
  document.body.append(target);
  app = mount(Playground, { target });
  flushSync();
});

afterEach(() => {
  if (app) unmount(app);
  app = null;
  userMedia = null;
  document.body.innerHTML = "";
});

const button = (name: string): HTMLButtonElement => {
  const match = [...target.querySelectorAll("button")].find((b) => accessibleName(b) === name);
  if (!match) throw new Error(`no button named "${name}"`);
  return match;
};
const polite = (): string => squash(target.querySelector('[data-testid="announcer-polite"]')?.textContent ?? "");

/** Lets the camera controller's promise chain settle, then flushes Svelte. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  flushSync();
}

describe("Playground accessible names (14.7)", () => {
  it("gives every focusable control a non-empty accessible name", () => {
    const check = (): void => {
      const controls = target.querySelectorAll("button, a[href], input, select, textarea, [tabindex]:not([tabindex='-1'])");
      expect(controls.length).toBeGreaterThan(0);
      for (const control of controls) expect(accessibleName(control), control.outerHTML).not.toBe("");
    };
    check();
    // Again with the Diagnostics panel expanded, which adds its own controls.
    button("Diagnostics").click();
    flushSync();
    check();
  });

  it("names the navigation, camera, fallback and diagnostics controls by their visible text", () => {
    const link = target.querySelector<HTMLAnchorElement>("header a[href]");
    expect(link && accessibleName(link)).toBe("Back to start");
    expect(button("Start camera").type).toBe("button");
    // The Spell is the default Active_Effect, so its Fallback_Controls are shown.
    for (const name of ["Summon fireball", "Charge fireball", "Release fireball", "Cancel fireball", "Toggle Shield"]) {
      expect(button(name).type).toBe("button");
    }
  });

  it("keeps the Diagnostics toggle name stable and carries its state in aria-expanded", () => {
    const toggle = button("Diagnostics");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    flushSync();
    expect(accessibleName(toggle)).toBe("Diagnostics");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // The export control lives inside the expanded panel.
    expect(button("Export JSON").type).toBe("button");
    toggle.click();
    flushSync();
    expect(accessibleName(toggle)).toBe("Diagnostics");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("names the notice dismiss button and describes it by the notice text", () => {
    // The notice only renders after a backgrounded tab with an active camera,
    // which jsdom cannot produce, so this checks the template.
    expect(componentSource).toMatch(
      /<p id="paused-notice-text">\{RESUMED_NOTICE\}<\/p>\s*<button type="button" aria-describedby="paused-notice-text"[^>]*>Dismiss notice<\/button>/,
    );
  });

  it("renames the stop control while a request is pending", async () => {
    button("Start camera").click();
    await settle();
    expect(button("Cancel camera request").type).toBe("button");
  });
});

describe("Playground effect picker (7.6)", () => {
  const radios = (): HTMLInputElement[] => [...target.querySelectorAll<HTMLInputElement>('input[type="radio"]')];

  it("is a native radio group with one named, described option per Effect", () => {
    const group = target.querySelector("fieldset");
    expect(group?.querySelector("legend")?.textContent).toBe("Choose one effect");
    const options = radios();
    expect(options.map((r) => r.value)).toEqual([...EFFECT_IDS]);
    expect(new Set(options.map((r) => r.name)).size).toBe(1);
    for (const radio of options) {
      const effect = EFFECT_DEFINITIONS[radio.value as keyof typeof EFFECT_DEFINITIONS];
      // Name is the label only; the description is not folded into it.
      expect(accessibleName(radio)).toBe(effect.label);
      expect(describedBy(radio)).toBe(effect.description);
    }
  });

  it("keeps exactly one option checked, following the Active_Effect after a selection", async () => {
    // A keyboard arrow press on a native radio checks it and fires the same
    // change event as this click; jsdom does not synthesize the key handling.
    const ghost = radios().find((r) => r.value === "ghost");
    ghost?.click();
    await settle();
    expect(radios().filter((r) => r.checked).map((r) => r.value)).toEqual(["ghost"]);
    expect(button("Toggle Ghost").type).toBe("button");
  });
});

describe("Playground live regions (14.8)", () => {
  it("renders both regions empty before any change", () => {
    const politeRegion = target.querySelector('[data-testid="announcer-polite"]');
    const alertRegion = target.querySelector('[data-testid="announcer-assertive"]');
    expect(politeRegion?.getAttribute("role")).toBe("status");
    expect(politeRegion?.getAttribute("aria-live")).toBe("polite");
    expect(alertRegion?.getAttribute("role")).toBe("alert");
    expect(polite()).toBe("");
  });

  it("announces the camera request, then the denial, with the camera status text", async () => {
    button("Start camera").click();
    await settle();
    expect(mediaRequests).toBe(1);
    expect(polite()).toBe(describeCameraStatus("requesting", null).announcement);

    userMedia?.reject(new DOMException("denied", "NotAllowedError"));
    await settle();
    expect(polite()).toBe(
      describeCameraStatus("denied", { reason: "permission-denied", errorName: "NotAllowedError" }).announcement,
    );
    expect(button("Retry camera").type).toBe("button");
  });

  it("announces a cancelled request as stopped", async () => {
    button("Start camera").click();
    await settle();
    button("Cancel camera request").click();
    await settle();
    expect(polite()).toBe(describeCameraStatus("stopped", null).announcement);
  });
});
