import './shared/styles/base.css';
import { mount, type Component } from 'svelte';
import { resolveAuthEntry } from './entry';
import AuthUnavailable from './features/auth/AuthUnavailable.svelte';
import { createAuthClient } from './features/auth/authClient';
import Login from './features/auth/Login.svelte';
import Chat from './features/chat/Chat.svelte';
import Landing from './features/landing/Landing.svelte';
import Playground from './features/playground/Playground.svelte';
import { isAuthView, resolveView, type ViewName } from './view';

const GUEST_VIEWS: Readonly<Record<Exclude<ViewName, 'login' | 'chat'>, Component>> = {
  landing: Landing,
  playground: Playground,
};

const target = document.getElementById('app');
if (!target) {
  throw new Error('Missing #app mount element in index.html');
}

const view = resolveView(window.location.pathname);

if (isAuthView(view)) {
  const auth = createAuthClient();
  void resolveAuthEntry(view, auth).then((entry) => {
    if ('replacePath' in entry && entry.replacePath !== undefined) {
      window.history.replaceState(null, '', entry.replacePath);
    }
    switch (entry.view) {
      case 'login':
        mount(Login, { target, props: { auth } });
        break;
      case 'chat':
        mount(Chat, { target, props: { me: entry.me } });
        break;
      case 'auth-unavailable':
        mount(AuthUnavailable, { target });
        break;
    }
  });
} else {
  // Landing and the guest Playground mount synchronously, as in M1.
  mount(GUEST_VIEWS[view], { target });
}
