/**
 * Decides which view to mount for an auth-dependent pathname (R3.13, M2.5 R1).
 * The Playground view never reaches this code, so the guest Playground stays
 * available without sign-in and makes no `/api` request.
 */
import type { AuthClient, Me } from './features/auth/authClient';
import type { HomeMode } from './features/chat/lobbySession';
import { VIEW_PATHS, type AuthViewName } from './view';

export type AuthEntry =
  /** `replacePath` is set when the address bar must change without a new history entry. */
  | { readonly view: 'login' }
  /** Administrator at `/admin` (or redirected there from `/` or `/login`). */
  | { readonly view: 'admin'; readonly me: Me; readonly replacePath?: string }
  /** A Tester at `/admin`. No Admin_API call is made. */
  | { readonly view: 'not-authorized'; readonly me: Me }
  | {
      readonly view: 'home';
      readonly mode: HomeMode;
      /** Present in Tester_Mode. */
      readonly me?: Me;
      /** The session state could not be read (network error or unexpected response). */
      readonly notice?: 'session-unavailable';
      readonly replacePath?: string;
    };

export const ADMIN_ROLE = 'admin';

function isAdministrator(me: Me): boolean {
  return me.user.role === ADMIN_ROLE;
}

export async function resolveAuthEntry(view: AuthViewName, auth: Pick<AuthClient, 'getMe'>): Promise<AuthEntry> {
  const result = await auth.getMe();
  if (view === 'admin') {
    if (result.kind === 'ok') {
      return isAdministrator(result.me) ? { view: 'admin', me: result.me } : { view: 'not-authorized', me: result.me };
    }
    // No session, or the state is unknown: the form is shown and reports its own errors.
    return { view: 'login' };
  }
  if (result.kind === 'ok' && isAdministrator(result.me)) {
    return { view: 'admin', me: result.me, replacePath: VIEW_PATHS.admin };
  }
  if (view === 'login') {
    // A signed-in Tester has nothing to do on the Login_View. When the session
    // state is unknown, the form is still shown: sign-in reports its own errors.
    return result.kind === 'ok'
      ? { view: 'home', mode: 'tester', me: result.me, replacePath: VIEW_PATHS.home }
      : { view: 'login' };
  }
  switch (result.kind) {
    case 'ok':
      return { view: 'home', mode: 'tester', me: result.me };
    case 'unauthenticated':
      return { view: 'home', mode: 'guest' };
    case 'network-error':
    case 'unexpected-response':
      return { view: 'home', mode: 'guest', notice: 'session-unavailable' };
  }
}
