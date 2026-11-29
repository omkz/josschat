/**
 * Decides which view to mount for an auth-dependent pathname (R3.13, R13.7).
 * The landing and Playground views never reach this code, so the guest
 * Playground stays available without sign-in and makes no `/api` request.
 */
import type { AuthClient, Me } from './features/auth/authClient';
import { VIEW_PATHS, type AuthViewName } from './view';

export type AuthEntry =
  /** `replacePath` is set when the address bar must change without a new history entry. */
  | { readonly view: 'login'; readonly replacePath?: string }
  | { readonly view: 'chat'; readonly me: Me; readonly replacePath?: string }
  /** The session state could not be read (network error or unexpected response). */
  | { readonly view: 'auth-unavailable' };

export async function resolveAuthEntry(view: AuthViewName, auth: Pick<AuthClient, 'getMe'>): Promise<AuthEntry> {
  const result = await auth.getMe();
  if (view === 'login') {
    // A signed-in Tester has nothing to do on the Login_View. When the session
    // state is unknown, the form is still shown: sign-in reports its own errors.
    return result.kind === 'ok' ? { view: 'chat', me: result.me, replacePath: VIEW_PATHS.chat } : { view: 'login' };
  }
  switch (result.kind) {
    case 'ok':
      return { view: 'chat', me: result.me };
    case 'unauthenticated':
      return { view: 'login', replacePath: VIEW_PATHS.login };
    case 'network-error':
    case 'unexpected-response':
      return { view: 'auth-unavailable' };
  }
}
