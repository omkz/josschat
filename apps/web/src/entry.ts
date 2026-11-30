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
  | {
      readonly view: 'home';
      readonly mode: HomeMode;
      /** Present in Tester_Mode. */
      readonly me?: Me;
      /** The session state could not be read (network error or unexpected response). */
      readonly notice?: 'session-unavailable';
      readonly replacePath?: string;
    };

export async function resolveAuthEntry(view: AuthViewName, auth: Pick<AuthClient, 'getMe'>): Promise<AuthEntry> {
  const result = await auth.getMe();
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
