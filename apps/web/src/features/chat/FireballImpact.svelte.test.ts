// @vitest-environment jsdom
/**
 * FireballImpact component (M7.1 Requirements 1.3, 3, 4.1) with an injected fake hub.
 * jsdom has no 2D or WebGL context: `getContext` is stubbed with a minimal 2D context.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImpactFireHub, ImpactFireSink } from '../../engines/render/impactFire';
import { IMPACT_BURST_MS, IMPACT_TOTAL_MS } from '../../engines/render/impactFire';
import FireballImpact, { IMPACT_REDUCED_MS } from './FireballImpact.svelte';

let mounted: ReturnType<typeof mount> | null = null;

function fakeHub(options: { refuse?: boolean } = {}) {
  const sinks: ImpactFireSink[] = [];
  const detached: ImpactFireSink[] = [];
  const hub: ImpactFireHub = {
    attach(sink) {
      if (options.refuse) return null;
      sinks.push(sink);
      return { detach: () => detached.push(sink) };
    },
    state: () => 'ready',
    activeSinks: () => sinks.length - detached.length,
    dispose: () => {},
  };
  return { hub, sinks, detached };
}

function render(props: { reducedMotion?: boolean; hub?: ImpactFireHub; onfinish?: () => void; now?: () => number }) {
  mounted = mount(FireballImpact, { target: document.body, props });
  flushSync();
  return document.querySelector<HTMLElement>('[data-testid="fireball-impact"]');
}

beforeEach(() => {
  vi.useFakeTimers();
  const ctx = { clearRect: vi.fn(), drawImage: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ctx as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('FireballImpact', () => {
  it('draws through the hub, is inert to pointer input and finishes once after 2.5 s', () => {
    const { hub, sinks, detached } = fakeHub();
    const onfinish = vi.fn();
    const el = render({ reducedMotion: false, hub, onfinish });
    expect(el?.dataset['mode']).toBe('gl');
    expect(el?.getAttribute('aria-hidden')).toBe('true');
    expect(sinks).toHaveLength(1);
    expect(sinks[0]!.seed).toBeGreaterThanOrEqual(0);
    expect(sinks[0]!.seed).toBeLessThan(1);
    vi.advanceTimersByTime(IMPACT_TOTAL_MS - 1);
    expect(onfinish).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onfinish).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(onfinish).toHaveBeenCalledTimes(1);
    unmount(mounted!);
    mounted = null;
    expect(detached).toEqual(sinks);
  });

  it('destroy before the end clears its timer and detaches its sink', () => {
    const { hub, sinks, detached } = fakeHub();
    const onfinish = vi.fn();
    render({ reducedMotion: false, hub, onfinish });
    vi.advanceTimersByTime(1000);
    unmount(mounted!);
    mounted = null;
    expect(detached).toEqual(sinks);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(IMPACT_TOTAL_MS);
    expect(onfinish).not.toHaveBeenCalled();
  });

  it('reduced motion shows the static glow, never touches the hub, and ends within 1 s', () => {
    const { hub, sinks } = fakeHub();
    const onfinish = vi.fn();
    const el = render({ reducedMotion: true, hub, onfinish });
    expect(el?.dataset['mode']).toBe('reduced');
    expect(el?.querySelector('.glow')).not.toBeNull();
    expect(el?.querySelector('canvas')).toBeNull();
    expect(sinks).toHaveLength(0);
    expect(IMPACT_REDUCED_MS).toBeLessThanOrEqual(1000);
    vi.advanceTimersByTime(IMPACT_REDUCED_MS);
    expect(onfinish).toHaveBeenCalledTimes(1);
  });

  it('falls back to CSS when the hub refuses', () => {
    const { hub } = fakeHub({ refuse: true });
    const el = render({ reducedMotion: false, hub });
    flushSync();
    expect(el?.dataset['mode']).toBe('css');
    expect(el?.querySelector('.css-flames')).not.toBeNull();
    expect(el?.querySelector('canvas')).toBeNull();
  });

  it('falls back to CSS when the shared surface becomes unavailable, keeping its timer', () => {
    const { hub, sinks } = fakeHub();
    const onfinish = vi.fn();
    const el = render({ reducedMotion: false, hub, onfinish });
    sinks[0]!.unavailable();
    flushSync();
    expect(el?.dataset['mode']).toBe('css');
    vi.advanceTimersByTime(IMPACT_TOTAL_MS);
    expect(onfinish).toHaveBeenCalledTimes(1);
  });

  it('copies the shared surface into its own canvas', () => {
    const { hub, sinks } = fakeHub();
    render({ reducedMotion: false, hub });
    const source = {} as CanvasImageSource;
    sinks[0]!.paint(source);
    const ctx = HTMLCanvasElement.prototype.getContext.call(document.createElement('canvas'), '2d') as unknown as {
      drawImage: ReturnType<typeof vi.fn>;
    };
    expect(ctx.drawImage).toHaveBeenCalledWith(source, 0, 0, 256, 192);
  });
});

describe('FireballImpact CSS fallback timing (M7.1 regression)', () => {
  it('context loss at 1200 ms fast-forwards the CSS envelope and suppresses the burst', () => {
    const { hub, sinks } = fakeHub();
    // Inject a clock that starts at zero and advances manually.
    let clock = 0;
    const now = () => clock;
    const el = render({ reducedMotion: false, hub, now });

    // Advance the simulated clock to 1200 ms and trigger GL loss.
    clock = 1200;
    sinks[0]!.unavailable();
    flushSync();

    expect(el?.dataset['mode']).toBe('css');

    // The css-life animation-delay should be -1200 ms to fast-forward to t=1200.
    const lifeEl = el?.querySelector<HTMLElement>('.css-life');
    expect(lifeEl).not.toBeNull();
    expect(lifeEl?.style.animationDelay).toBe('-1200ms');

    // 1200 ms > IMPACT_BURST_MS: the burst element must be absent.
    expect(IMPACT_BURST_MS).toBeLessThan(1200);
    expect(el?.querySelector('.css-burst')).toBeNull();
  });

  it('context loss before the burst ends fast-forwards both burst and life correctly', () => {
    const { hub, sinks } = fakeHub();
    let clock = 0;
    const now = () => clock;
    const el = render({ reducedMotion: false, hub, now });

    // 100 ms is inside the burst window.
    clock = 100;
    sinks[0]!.unavailable();
    flushSync();

    expect(el?.dataset['mode']).toBe('css');

    const lifeEl = el?.querySelector<HTMLElement>('.css-life');
    expect(lifeEl?.style.animationDelay).toBe('-100ms');

    const burstEl = el?.querySelector<HTMLElement>('.css-burst');
    expect(burstEl).not.toBeNull();
    expect(burstEl?.style.animationDelay).toBe('-100ms');
  });

  it('the total lifetime is still 2.5 s regardless of when the fallback activates', () => {
    const { hub, sinks } = fakeHub();
    let clock = 0;
    const now = () => clock;
    const onfinish = vi.fn();
    render({ reducedMotion: false, hub, onfinish, now });

    // Switch to CSS fallback at 1200 ms.
    clock = 1200;
    sinks[0]!.unavailable();
    flushSync();

    // The original timer was set for IMPACT_TOTAL_MS (2500 ms) at mount.
    // Advance up to but not including that point, then to it exactly.
    vi.advanceTimersByTime(IMPACT_TOTAL_MS - 1);
    expect(onfinish).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onfinish).toHaveBeenCalledTimes(1);
  });
});

it.each([true, false])('isolates shake and never restarts it on fallback (reduced=%s)', (reducedMotion) => {
  const media = document.createElement('div');
  media.dataset['impactMedia'] = '';
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ cancel }));
  Object.defineProperties(media, {
    clientWidth: { value: 640 },
    clientHeight: { value: 480 },
    animate: { value: animate },
  });
  document.body.append(media);
  const { hub, sinks } = fakeHub();
  render({ hub, reducedMotion });
  expect(animate).toHaveBeenCalledTimes(reducedMotion ? 0 : 1);
  if (!reducedMotion) {
    expect(animate).toHaveBeenCalledWith(expect.any(Array), { duration: 150 });
    vi.advanceTimersByTime(100);
    sinks[0]!.unavailable();
    flushSync();
    expect(animate).toHaveBeenCalledTimes(1);
  }
  unmount(mounted!);
  mounted = null;
  expect(cancel).toHaveBeenCalledTimes(reducedMotion ? 0 : 1);
});
