/** Top-level views selectable by pathname. */
export type ViewName = 'landing' | 'playground';

/** Canonical pathname for each view. */
export const VIEW_PATHS: Readonly<Record<ViewName, string>> = {
  landing: '/',
  playground: '/playground',
};

/**
 * Maps a URL pathname to a view. A single trailing slash is ignored, so
 * `/playground/` resolves like `/playground`. Every other pathname resolves
 * to the landing view.
 */
export function resolveView(pathname: string): ViewName {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return normalized === VIEW_PATHS.playground ? 'playground' : 'landing';
}
