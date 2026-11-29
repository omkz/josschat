/** Pathname-based view switch (R13.7), including the unchanged M1 paths. */
import { describe, expect, it } from 'vitest';
import { isAuthView, resolveView, VIEW_PATHS } from './view';

describe('resolveView', () => {
  it.each([
    ['/', 'landing'],
    ['/playground', 'playground'],
    ['/playground/', 'playground'],
    ['/login', 'login'],
    ['/login/', 'login'],
    ['/chat', 'chat'],
    ['/chat/', 'chat'],
    ['/unknown', 'landing'],
    ['/chat/extra', 'landing'],
    ['/Chat', 'landing'],
    ['//', 'landing'],
  ])('maps %s to %s', (pathname, view) => {
    expect(resolveView(pathname)).toBe(view);
  });

  it('round-trips every canonical path', () => {
    for (const [view, path] of Object.entries(VIEW_PATHS)) {
      expect(resolveView(path)).toBe(view);
    }
  });
});

describe('isAuthView', () => {
  it('is true only for the login and chat views', () => {
    expect(isAuthView('login')).toBe(true);
    expect(isAuthView('chat')).toBe(true);
    expect(isAuthView('landing')).toBe(false);
    expect(isAuthView('playground')).toBe(false);
  });
});
