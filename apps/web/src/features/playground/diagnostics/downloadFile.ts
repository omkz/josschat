/**
 * Saves text as a local file through a temporary `<a download>` (Requirement
 * 12.5). Nothing is uploaded. The browser globals are injected so the helper
 * can be tested with fakes.
 *
 * The object URL is revoked on every path: after the click (deferred one task,
 * so the browser has started the download) or immediately when anything
 * before it throws.
 */
export interface DownloadAnchor {
  href: string;
  download: string;
  rel: string;
  click(): void;
  remove(): void;
}

export interface DownloadEnvironment {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  createAnchor(): DownloadAnchor;
  /** Attaches the anchor to the document; some browsers ignore clicks on detached anchors. */
  attach(anchor: DownloadAnchor): void;
  /** Runs `callback` after the current task. */
  defer(callback: () => void): void;
}

export function downloadTextFile(filename: string, text: string, type: string, env: DownloadEnvironment): void {
  const url = env.createObjectURL(new Blob([text], { type }));
  let anchor: DownloadAnchor | null = null;
  try {
    anchor = env.createAnchor();
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    env.attach(anchor);
    anchor.click();
  } catch (cause: unknown) {
    anchor?.remove();
    env.revokeObjectURL(url);
    throw cause;
  }
  const attached = anchor;
  env.defer(() => {
    attached.remove();
    env.revokeObjectURL(url);
  });
}

/** The real browser environment. */
export function browserDownloadEnvironment(): DownloadEnvironment {
  return {
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    createAnchor: () => document.createElement("a"),
    attach: (anchor) => document.body.append(anchor as HTMLAnchorElement),
    defer: (callback) => void window.setTimeout(callback, 0),
  };
}
