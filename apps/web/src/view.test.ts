/** Pathname-based view switch (R13.7, M2.5 R1), including the unchanged M1 paths. */
import { describe, expect, it } from 'vitest';
import { isAuthView, resolveView, VIEW_PATHS } from './view';

describe('resolveView', () => {
  it.each([
    ['/', 'home'],
    ['/playground', 'playground'],
    ['/playground/', 'playground'],
    ['/login', 'login'],
    ['/login/', 'login'],
    // The former lobby path opens Home; main.ts replaces it with `/`.
    ['/chat', 'home'],
    ['/chat/', 'home'],
    ['/unknown', 'home'],
    ['/chat/extra', 'home'],
    ['/Chat', 'home'],
    ['//', 'home'],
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
  it('is true only for the home and login views', () => {
    expect(isAuthView('home')).toBe(true);
    expect(isAuthView('login')).toBe(true);
    expect(isAuthView('playground')).toBe(false);
  });
});
