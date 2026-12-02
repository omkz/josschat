import './shared/styles/base.css';
import { mount } from 'svelte';
import { resolveAuthEntry } from './entry';
import { createAuthClient } from './features/auth/authClient';
import AdminDashboard from './features/admin/AdminDashboard.svelte';
import NotAuthorized from './features/admin/NotAuthorized.svelte';
import Login from './features/auth/Login.svelte';
import Home from './features/chat/Home.svelte';
import Playground from './features/playground/Playground.svelte';
import { isAuthView, LEGACY_CHAT_PATH, normalizePath, resolveView, VIEW_PATHS } from './view';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Missing #app mount element in index.html');
}

const view = resolveView(window.location.pathname);
if (isAuthView(view)) {
  // `/chat` is the former lobby path: show Home at `/` without a new history entry (M2.5 R1.4).
  if (normalizePath(window.location.pathname) === LEGACY_CHAT_PATH) {
    window.history.replaceState(null, '', VIEW_PATHS.home);
  }
  const auth = createAuthClient();
  void resolveAuthEntry(view, auth).then((entry) => {
    switch (entry.view) {
      case 'login':
        mount(Login, {
          target,
          props:
            view === 'admin' ? { auth, onSignedIn: () => window.location.assign(VIEW_PATHS.admin) } : { auth },
        });
        break;
      case 'admin':
        if (entry.replacePath !== undefined) {
          window.history.replaceState(null, '', entry.replacePath);
        }
        mount(AdminDashboard, { target, props: { me: entry.me, auth } });
        break;
      case 'not-authorized':
        mount(NotAuthorized, { target });
        break;
      case 'home':
        if (entry.replacePath !== undefined) {
          window.history.replaceState(null, '', entry.replacePath);
        }
        mount(Home, { target, props: { mode: entry.mode, me: entry.me, notice: entry.notice, auth } });
        break;
    }
  });
} else {
  // The guest Playground mounts synchronously, as in M1.
  mount(Playground, { target });
}
