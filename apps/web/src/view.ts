/** Top-level views selectable by pathname (R13.7). */
export type ViewName = 'landing' | 'playground' | 'login' | 'chat';

/** Views that need the session state before they can be shown. */
export type AuthViewName = Extract<ViewName, 'login' | 'chat'>;

/** Canonical pathname for each view. */
export const VIEW_PATHS: Readonly<Record<ViewName, string>> = {
  landing: '/',
  playground: '/playground',
  login: '/login',
  chat: '/chat',
};

const VIEW_BY_PATH: ReadonlyMap<string, ViewName> = new Map(
  (Object.entries(VIEW_PATHS) as [ViewName, string][]).map(([view, path]) => [path, view]),
);

/**
 * Maps a URL pathname to a view. A single trailing slash is ignored, so
 * `/playground/` resolves like `/playground`. Every other pathname resolves
 * to the landing view.
 */
export function resolveView(pathname: string): ViewName {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return VIEW_BY_PATH.get(normalized) ?? 'landing';
}

export function isAuthView(view: ViewName): view is AuthViewName {
  return view === 'login' || view === 'chat';
}
