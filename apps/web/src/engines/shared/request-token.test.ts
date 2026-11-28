import { describe, expect, it, vi } from 'vitest';
import { createRequestTokenSource, withRequestToken } from './request-token';

/** A request whose settlement is controlled by the test. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets fire-and-forget microtasks (release, its rejection handler) run. */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('createRequestTokenSource', () => {
  it('starts at 0 and invalidate makes earlier tokens stale', () => {
    const source = createRequestTokenSource();
    expect(source.current()).toBe(0);
    expect(source.isCurrent(0)).toBe(true);

    expect(source.invalidate()).toBe(1);
    expect(source.current()).toBe(1);
    expect(source.isCurrent(0)).toBe(false);
    expect(source.isCurrent(1)).toBe(true);
  });
});

describe('withRequestToken', () => {
  it('returns the value and does not release it when the token is still current', async () => {
    const source = createRequestTokenSource();
    const release = vi.fn();
    const value = { id: 'stream' };

    const result = await withRequestToken(source, () => Promise.resolve(value), release);

    expect(result).toEqual({ status: 'current', value });
    expect(result.status === 'current' && result.value).toBe(value);
    expect(release).not.toHaveBeenCalled();
    expect(source.current()).toBe(0);
  });

  it('releases a value that resolves after invalidation and reports stale', async () => {
    const source = createRequestTokenSource();
    const release = vi.fn();
    const request = deferred<{ id: string }>();
    const value = { id: 'late-stream' };

    const pending = withRequestToken(source, () => request.promise, release);
    source.invalidate();
    request.resolve(value);

    await expect(pending).resolves.toEqual({ status: 'stale' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(value);
  });

  it('reports stale without throwing when no release callback is given', async () => {
    const source = createRequestTokenSource();
    const request = deferred<number>();

    const pending = withRequestToken(source, () => request.promise);
    source.invalidate();
    request.resolve(42);

    await expect(pending).resolves.toEqual({ status: 'stale' });
  });

  it('captures the token at call time, so a request issued after invalidation is current', async () => {
    const source = createRequestTokenSource();
    const stale = deferred<string>();
    const pendingStale = withRequestToken(source, () => stale.promise);

    source.invalidate();
    const pendingCurrent = withRequestToken(source, () => Promise.resolve('fresh'));
    stale.resolve('old');

    await expect(pendingStale).resolves.toEqual({ status: 'stale' });
    await expect(pendingCurrent).resolves.toEqual({ status: 'current', value: 'fresh' });
  });

  it('keeps requests issued under the same token current together', async () => {
    const source = createRequestTokenSource();
    const [a, b] = await Promise.all([
      withRequestToken(source, () => Promise.resolve('face')),
      withRequestToken(source, () => Promise.resolve('hand')),
    ]);

    expect(a).toEqual({ status: 'current', value: 'face' });
    expect(b).toEqual({ status: 'current', value: 'hand' });
    expect(source.current()).toBe(0);
  });

  it('swallows a synchronous throw from release on a stale result', async () => {
    const source = createRequestTokenSource();
    const request = deferred<string>();
    const release = vi.fn(() => {
      throw new Error('release failed');
    });

    const pending = withRequestToken(source, () => request.promise, release);
    source.invalidate();
    request.resolve('late');

    await expect(pending).resolves.toEqual({ status: 'stale' });
    expect(release).toHaveBeenCalledWith('late');
  });

  it('does not await an async release and swallows its rejection', async () => {
    const source = createRequestTokenSource();
    const request = deferred<string>();
    const releaseDone = deferred<void>();
    const release = vi.fn(() => releaseDone.promise);

    const pending = withRequestToken(source, () => request.promise, release);
    source.invalidate();
    request.resolve('late');

    // Resolves while release is still pending, so release is not awaited.
    await expect(pending).resolves.toEqual({ status: 'stale' });
    expect(release).toHaveBeenCalledWith('late');

    // Vitest fails the run on unhandled rejections, so this also checks that
    // the helper attached a handler to the release promise.
    releaseDone.reject(new Error('async release failed'));
    await flushMicrotasks();
  });

  it('rethrows the original error when the request rejects while current', async () => {
    const source = createRequestTokenSource();
    const release = vi.fn();
    const error = new Error('NotAllowedError');

    await expect(withRequestToken(source, () => Promise.reject(error), release)).rejects.toBe(
      error,
    );
    expect(release).not.toHaveBeenCalled();
  });

  it('discards the error when the request rejects after invalidation', async () => {
    const source = createRequestTokenSource();
    const release = vi.fn();
    const request = deferred<string>();

    const pending = withRequestToken(source, () => request.promise, release);
    source.invalidate();
    request.reject(new Error('aborted'));

    await expect(pending).resolves.toEqual({ status: 'stale' });
    expect(release).not.toHaveBeenCalled();
  });

  it('treats a synchronous throw in request as a rejection', async () => {
    const source = createRequestTokenSource();
    const error = new Error('sync failure');

    await expect(
      withRequestToken<string>(source, () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });

  it('never invalidates the source itself', async () => {
    const source = createRequestTokenSource();
    await withRequestToken(source, () => Promise.resolve(1));
    await withRequestToken(source, () => Promise.reject(new Error('x'))).catch(() => undefined);
    expect(source.current()).toBe(0);
  });
});
