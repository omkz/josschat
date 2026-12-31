<script module lang="ts">
  /** Reduced-motion glow: fades out within 1 s (Requirement 3.1). */
  export const IMPACT_REDUCED_MS = 900;
</script>

<script lang="ts">
  // Fireball Impact overlay (M7.1). Mounted inside the target panel's cell by the view, one
  // instance per landed flight. A `pointer-events: none` layer clipped to that cell, never
  // drawn into the Composite_Canvas, so the Outgoing_Video_Track never carries it.
  //
  // Lifetime: its own timer, independent of the flight (Requirement 1.3): 2.5 s, or the
  // reduced-motion glow time. `onfinish` runs once when the timer ends; destroy clears the
  // timer and detaches the sink, so a replaced or removed instance never reports.
  import { onDestroy, untrack } from 'svelte';
  import { FIREBALL_RENDER } from '../../engines/render/effects/fireballVisual';
  import {
    IMPACT_BURST_MS,
    IMPACT_FIRE_HEIGHT_PX,
    IMPACT_FIRE_WIDTH_PX,
    IMPACT_TOTAL_MS,
    shouldUseImpactFireGl,
    type ImpactFireHub,
  } from '../../engines/render/impactFire';

  /** Monotonic clock injected in tests; defaults to performance.now. */
  export type NowFn = () => number;
  import { getSharedImpactFireHub } from './sharedImpactFire';

  interface Props {
    /** Called once when this Impact's own timer ends. */
    onfinish?: () => void;
    /** Defaults to `(prefers-reduced-motion: reduce)` at mount. */
    reducedMotion?: boolean;
    /** Injected in tests; defaults to the page-wide hub. */
    hub?: ImpactFireHub;
    /** Monotonic clock in ms; defaults to `performance.now`. Injected in tests. */
    now?: NowFn;
  }

  let { onfinish, reducedMotion, hub, now = () => performance.now() }: Props = $props();

  /**
   * Time of mount for elapsed-ms calculation when the GL surface is lost. `untrack`
   * captures the initial `now` value without creating a reactive dependency on the prop.
   */
  const startMs = untrack(() => now());

  function cssColor(hex: number): string {
    return `#${hex.toString(16).padStart(6, '0')}`;
  }

  const colors =
    `--hot: ${cssColor(FIREBALL_RENDER.HOT_COLOR)}; --mid: ${cssColor(FIREBALL_RENDER.MID_COLOR)};` +
    ` --edge: ${cssColor(FIREBALL_RENDER.EDGE_COLOR)};`;
  const timing =
    `--total-ms: ${IMPACT_TOTAL_MS}ms; --burst-ms: ${IMPACT_BURST_MS}ms; --reduced-ms: ${IMPACT_REDUCED_MS}ms;`;

  const reduced =
    untrack(() => reducedMotion) ?? (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);

  // 'gl': the Impact fire shader on the shared surface. 'css': slow gradients (no WebGL,
  // render failure or context loss). 'reduced': a static glow at the panel bottom.
  let mode = $state<'gl' | 'css' | 'reduced'>(
    reduced ? 'reduced' : shouldUseImpactFireGl(false, typeof requestAnimationFrame === 'function') ? 'gl' : 'css',
  );
  // Per-Impact variation for the CSS look (the shader takes the same seed).
  const seed = Math.random();
  const cssVars = `--sway-ms: ${3200 + Math.round(seed * 1400)}ms; --drift-ms: ${4100 + Math.round((1 - seed) * 1500)}ms; --phase: ${-seed * 3}s;`;

  // Elapsed time when WebGL became unavailable; used to fast-forward CSS animations so they
  // continue from the right point in the envelope rather than restarting from zero.
  let cssOffsetMs = $state(0);
  // True when the burst period (< IMPACT_BURST_MS) has already passed at the fallback moment.
  let burstOver = $state(false);

  // Derived CSS offset variables: when WebGL is lost mid-impact, negative animation-delay
  // fast-forwards the CSS fallback to the right point in the envelope. Using $derived here
  // so the template re-renders once when cssOffsetMs is set.
  const lifeDelay = $derived(`${-cssOffsetMs}ms`);
  const burstDelay = $derived(burstOver ? '' : `${-cssOffsetMs}ms`);

  let rootEl = $state<HTMLElement | null>(null);
  let canvas = $state<HTMLCanvasElement | null>(null);
  // The keyed overlay owns the shake. Switching renderers never remounts this layer.
  $effect(() => {
    if (reduced) return;
    const media = rootEl?.parentElement?.querySelector<HTMLElement>('[data-impact-media]');
    if (!media?.animate) return;
    const side = Math.min(media.clientWidth, media.clientHeight);
    if (side < 150) return;
    // Overscan by the current displacement on both sides, returning to the original crop.
    const frame = (x: number, y: number) => ({
      transform: `translate(${x}px, ${y}px) scale(${1 + 2 * Math.max(Math.abs(x), Math.abs(y)) / side})`,
    });
    const shake = media.animate(
      [frame(0, 0), frame(-2.5, 1), frame(1.7, -0.8), frame(-1, 0.4), frame(0.5, 0), frame(0, 0)],
      { duration: 150 },
    );
    return () => shake.cancel();
  });

  let aspect = IMPACT_FIRE_WIDTH_PX / IMPACT_FIRE_HEIGHT_PX;

  $effect(() => {
    const root = rootEl;
    if (root === null) return;
    const measure = (): void => {
      const { width, height } = root.getBoundingClientRect();
      if (width > 0 && height > 0) aspect = width / height;
    };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  });

  $effect(() => {
    const target = canvas;
    if (target === null) return;
    const ctx = target.getContext('2d');
    if (ctx === null) {
      mode = 'css';
      return;
    }
    let handle: ReturnType<ImpactFireHub['attach']> = null;
    try {
      handle = (hub ?? getSharedImpactFireHub()).attach({
        seed,
        get aspect() {
          return aspect;
        },
        paint(source) {
          ctx.clearRect(0, 0, target.width, target.height);
          ctx.drawImage(source, 0, 0, target.width, target.height);
        },
        unavailable() {
          const elapsed = now() - startMs;
          cssOffsetMs = elapsed;
          burstOver = elapsed >= IMPACT_BURST_MS;
          mode = 'css';
        },
      });
    } catch {
      handle = null;
    }
    if (handle === null) mode = 'css';
    return () => handle?.detach();
  });

  let finished = false;
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(
    () => {
      timer = null;
      if (finished) return;
      finished = true;
      onfinish?.();
    },
    reduced ? IMPACT_REDUCED_MS : IMPACT_TOTAL_MS,
  );

  onDestroy(() => {
    finished = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  });
</script>

<div
  class="impact"
  data-testid="fireball-impact"
  data-mode={mode}
  aria-hidden="true"
  bind:this={rootEl}
  style="{colors} {timing} {cssVars}"
>
  {#if mode === 'gl'}
    <canvas bind:this={canvas} width={IMPACT_FIRE_WIDTH_PX} height={IMPACT_FIRE_HEIGHT_PX}></canvas>
  {:else if mode === 'css'}
    <div class="css-life" style="animation-delay: {lifeDelay}">
      {#if !burstOver}
        <div class="css-burst" style="animation-delay: {burstDelay}"></div>
      {/if}
      <div class="css-flames">
        <div class="layer back"></div>
        <div class="layer front"></div>
      </div>
    </div>
  {:else}
    <div class="glow"></div>
  {/if}
</div>

<style>
  .impact {
    position: absolute;
    inset: 0;
    z-index: 1;
    overflow: hidden;
    border-radius: var(--panel-radius, 0);
    pointer-events: none;
  }
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  /* No-WebGL fallback: slow-moving gradients in the palette, same 2.5 s envelope. */
  .css-life {
    position: absolute;
    inset: 0;
    opacity: 0;
    animation: life var(--total-ms) linear forwards;
  }
  .css-burst {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 40vmin;
    height: 40vmin;
    margin: -20vmin 0 0 -20vmin;
    border-radius: 50%;
    background: radial-gradient(
      circle,
      color-mix(in srgb, var(--hot) 85%, transparent) 0%,
      color-mix(in srgb, var(--mid) 55%, transparent) 35%,
      transparent 70%
    );
    opacity: 0;
    animation: burst var(--burst-ms) ease-out forwards;
  }
  .css-flames {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 28%;
  }
  .layer {
    position: absolute;
    inset: -10% -15% 0;
    background:
      radial-gradient(ellipse 22% 85% at 18% 100%, color-mix(in srgb, var(--mid) 80%, transparent) 0%, transparent 100%),
      radial-gradient(ellipse 18% 100% at 46% 100%, color-mix(in srgb, var(--hot) 55%, transparent) 0%, transparent 100%),
      radial-gradient(ellipse 24% 75% at 74% 100%, color-mix(in srgb, var(--mid) 75%, transparent) 0%, transparent 100%),
      linear-gradient(to top, color-mix(in srgb, var(--edge) 85%, transparent) 0%, transparent 100%);
    transform-origin: 50% 100%;
    animation: sway var(--sway-ms) ease-in-out var(--phase) infinite alternate;
  }
  .layer.back {
    opacity: 0.7;
    filter: blur(2px);
    animation-duration: var(--drift-ms);
    animation-direction: alternate-reverse;
  }
  /* Reduced motion: a static glow at the panel bottom that only fades (Requirement 3.1). */
  .glow {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 30%;
    background: radial-gradient(
      ellipse 70% 100% at 50% 100%,
      color-mix(in srgb, var(--mid) 55%, transparent) 0%,
      color-mix(in srgb, var(--edge) 30%, transparent) 55%,
      transparent 100%
    );
    animation: glow var(--reduced-ms) ease-out forwards;
  }
  /* Rise over the first 250 ms (10%), hold to 2.0 s (80%), fade out by 2.5 s (impactFire.ts). */
  @keyframes life {
    0% {
      opacity: 0;
    }
    10% {
      opacity: 1;
    }
    80% {
      opacity: 1;
    }
    100% {
      opacity: 0;
    }
  }
  @keyframes burst {
    0% {
      opacity: 0;
      transform: scale(0.4);
    }
    18% {
      opacity: 1;
    }
    100% {
      opacity: 0;
      transform: scale(1.3);
    }
  }
  @keyframes sway {
    from {
      transform: translateX(-3%) scaleY(0.94);
    }
    to {
      transform: translateX(3%) scaleY(1.04);
    }
  }
  @keyframes glow {
    from {
      opacity: 1;
    }
    to {
      opacity: 0;
    }
  }
</style>
