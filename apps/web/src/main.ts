import './shared/styles/base.css';
import { mount, type Component } from 'svelte';
import Landing from './features/landing/Landing.svelte';
import Playground from './features/playground/Playground.svelte';
import { resolveView, type ViewName } from './view';

const VIEWS: Readonly<Record<ViewName, Component>> = {
  landing: Landing,
  playground: Playground,
};

const target = document.getElementById('app');
if (!target) {
  throw new Error('Missing #app mount element in index.html');
}

const app = mount(VIEWS[resolveView(window.location.pathname)], { target });

export default app;
