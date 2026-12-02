/** Top-level views selectable by pathname (R13.7, M2.5 R1). */
export type ViewName = 'home' | 'playground' | 'login' | 'admin';
/** Views that need the session state before they can be shown. */
export type AuthViewName = Extract<ViewName, 'home' | 'login' | 'admin'>;
/** Canonical pathname for each view. */
export const VIEW_PATHS: Readonly<Record<ViewName, string>> = {
  home: '/',
  playground: '/playground',
  login: '/login',
  admin: '/admin',
};
/** Former lobby path; it now opens the Home_View and is replaced by `/` (M2.5 R1.4). */
export const LEGACY_CHAT_PATH = '/chat';

const VIEW_BY_PATH: ReadonlyMap<string, ViewName> = new Map(
  (Object.entries(VIEW_PATHS) as [ViewName, string][]).map(([view, path]) => [path, view]),
);

/** Strips a single trailing slash, so `/playground/` resolves like `/playground`. */
export function normalizePath(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

/**
 * Maps a URL pathname to a view. A single trailing slash is ignored. `/chat`
 * and every other unknown pathname resolve to the home view.
 */
export function resolveView(pathname: string): ViewName {
  return VIEW_BY_PATH.get(normalizePath(pathname)) ?? 'home';
}

export function isAuthView(view: ViewName): view is AuthViewName {
  return view === 'home' || view === 'login' || view === 'admin';
}
