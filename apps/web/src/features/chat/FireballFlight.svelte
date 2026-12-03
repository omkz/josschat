<script lang="ts">
  // Cross_Screen_Animation overlay (R5.1, R5.2, R5.4-R5.6). A CSS-only orb
  // travels between the centres of two Video_Stage panels. It is drawn above
  // the stage, outside the Composite_Canvas, so the Outgoing_Video_Track never
  // carries it (R5.3). Positions come from layout rectangles in screen
  // coordinates, which ignore the Local_Preview mirroring (R5.5). The parent
  // mounts one instance per flight and removes it when the flight ends.
  import { onMount } from 'svelte';
  import { FIREBALL_RENDER } from '../../engines/render/effects/fireballVisual';
  import { FIREBALL_FLIGHT_MS } from '../../engines/rtc/interaction';
  import { createFlameLook, createFlightLook, type FlightLook } from './fireballFlightLook';

  interface Props {
    /** Outgoing travels Local_Panel -> Remote_Panel, incoming the reverse. */
    direction: 'outgoing' | 'incoming';
    /** Source panel element. */
    from: HTMLElement;
    /** Target panel element. */
    to: HTMLElement;
    /** Positioned Video_Stage element the overlay is placed in. */
    stage: HTMLElement;
  }

  let { direction, from, to, stage }: Props = $props();

  /** Reduced-motion glow duration; R5.6 allows at most 1 second. */
  const GLOW_MS = 800;

  function cssColor(hex: number): string {
    return `#${hex.toString(16).padStart(6, '0')}`;
  }

  // Reuse the M1 Fireball palette without touching the M1 renderer (R5.4).
  const colors = `--hot: ${cssColor(FIREBALL_RENDER.HOT_COLOR)}; --mid: ${cssColor(FIREBALL_RENDER.MID_COLOR)}; --edge: ${cssColor(FIREBALL_RENDER.EDGE_COLOR)};`;

  // Spell flame parameters (colour ramp, upward bias, rise and flicker periods), once per flight.
  const flame = createFlameLook();
  const flameVars =
    `--up: ${(flame.upExtent / (flame.upExtent + flame.downExtent)) * 100}%; --down: ${(flame.downExtent / (flame.upExtent + flame.downExtent)) * 100}%;` +
    ` --flame-h: ${(flame.upExtent + flame.downExtent) * 50}%; --flame-top: ${-(flame.upExtent - 1) * 50}%;` +
    ` --s1: ${flame.stops[1]}%; --s2: ${flame.stops[2]}%; --glow-a: ${flame.glowAlpha * 100}%;` +
    ` --lick-fast: ${flame.lickFastMs}ms; --lick-slow: ${flame.lickSlowMs}ms; --flicker: ${flame.flickerMs}ms; --sway: ${flame.swayMs}ms;`;
  let geometry = $state<string | null>(null);
  // Computed once per flight; no per-frame work. Embers and trail are pure CSS animations.
  let look = $state<FlightLook | null>(null);

  onMount(() => {
    const s = stage.getBoundingClientRect();
    const a = from.getBoundingClientRect();
    const b = to.getBoundingClientRect();
    const fromX = a.left - s.left + a.width / 2;
    const fromY = a.top - s.top + a.height / 2;
    const toX = b.left - s.left + b.width / 2;
    const toY = b.top - s.top + b.height / 2;
    look = createFlightLook(
      fromX,
      fromY,
      toX,
      toY,
      FIREBALL_FLIGHT_MS,
      Math.min(1.5, Math.max(0.6, Math.min(s.width, s.height) / FIREBALL_RENDER.REFERENCE_MIN_DIMENSION_PX)),
      (Math.random() * 0x7fffffff) | 0,
    );
    geometry =
      `--from-x: ${fromX}px; --from-y: ${fromY}px; --to-x: ${toX}px; --to-y: ${toY}px;` +
      ` --target-left: ${b.left - s.left}px; --target-top: ${b.top - s.top}px;` +
      ` --target-w: ${b.width}px; --target-h: ${b.height}px;`;
  });
</script>

{#if geometry !== null}
  <div
    class="flight"
    data-direction={direction}
    aria-hidden="true"
    style="{colors} {flameVars} {geometry} --flight-ms: {FIREBALL_FLIGHT_MS}ms; --glow-ms: {GLOW_MS}ms;"
  >
    {#if look !== null}
      <div class="trail" style="--angle: {look.angleDeg}deg; --len: {look.lengthPx}px;"></div>
      {#each look.embers as e}
        <span
          class="ember"
          style="left: {e.x}px; top: {e.y}px; --size: {e.sizePx}px; --ex: {e.dx}px; --ey: {e.dy}px; --delay: {e.delayMs}ms; --life: {e.lifeMs}ms;"
        ></span>
      {/each}
    {/if}
    <div class="orb">
      <div class="head">
        <div class="tongue t1"></div>
        <div class="tongue t2"></div>
        <div class="body"></div>
        <div class="core"></div>
      </div>
    </div>
    <div class="glow"></div>
  </div>
{/if}

<style>
  .flight {
    position: absolute;
    inset: 0;
    z-index: 5;
    overflow: hidden;
    pointer-events: none;
  }

  .orb {
    position: absolute;
    left: 0;
    top: 0;
    width: 4.5rem;
    height: 4.5rem;
    margin: -2.25rem 0 0 -2.25rem;
    opacity: 0;
    will-change: transform, opacity;
    animation: travel var(--flight-ms) ease-in forwards;
  }

  /* The flame is drawn screen-up (not rotated to the travel direction), like the Spell flame. */
  .head {
    position: absolute;
    inset: 0;
  }
  /* Flame body, from the Spell shader: hot -> mid -> edge ramp, tongues biased upward
     (p.y * 0.62 up, p.y * 1.08 down), so the upper half is taller than the lower half. */
  .body {
    position: absolute;
    left: 0;
    width: 100%;
    top: var(--flame-top);
    height: var(--flame-h);
    border-radius: 50% 50% 50% 50% / var(--up) var(--up) var(--down) var(--down);
    background:
      radial-gradient(ellipse 50% 100% at 50% 100%, var(--hot) 0%, var(--mid) var(--s1), var(--edge) var(--s2), transparent 100%) 0 0 / 100% var(--up) no-repeat,
      radial-gradient(ellipse 50% 100% at 50% 0%, var(--hot) 0%, var(--mid) var(--s1), var(--edge) var(--s2), transparent 100%) 0 100% / 100% var(--down) no-repeat;
    box-shadow: 0 0 2rem 0.4rem color-mix(in srgb, var(--mid) var(--glow-a), transparent);
    transform-origin: 50% 63%;
    animation:
      flicker var(--flicker) ease-in-out infinite alternate,
      sway var(--sway) ease-in-out infinite alternate;
    will-change: transform;
  }
  /* Rising wisps: Spell noise features scroll upward at 1.6 and 1.1 units/s. */
  .tongue {
    position: absolute;
    bottom: 45%;
    width: 34%;
    height: 78%;
    border-radius: 50% 50% 50% 50% / 72% 72% 28% 28%;
    background: linear-gradient(
      to top,
      color-mix(in srgb, var(--mid) 90%, transparent) 0%,
      color-mix(in srgb, var(--edge) 60%, transparent) 55%,
      transparent 100%
    );
    transform-origin: 50% 100%;
    opacity: 0;
    will-change: transform, opacity;
  }
  .t1 {
    left: 18%;
    animation: rise var(--lick-fast) ease-out infinite;
  }
  .t2 {
    left: 50%;
    width: 28%;
    height: 64%;
    animation: rise var(--lick-slow) ease-out -0.35s infinite;
  }
  /* Hot core with bloom-like falloff. */
  .core {
    position: absolute;
    left: 30%;
    top: 30%;
    width: 40%;
    height: 40%;
    border-radius: 50%;
    background: radial-gradient(circle, #fff 0%, var(--hot) 45%, transparent 100%);
    box-shadow:
      0 0 0.6rem 0.25rem var(--hot),
      0 0 1.6rem 0.8rem color-mix(in srgb, var(--mid) 60%, transparent);
    animation: pulse 260ms ease-in-out infinite alternate;
  }

  .trail {
    position: absolute;
    left: 0;
    top: 0;
    width: var(--len);
    height: 2.2rem;
    margin-top: -1.1rem;
    border-radius: 0 50% 50% 0 / 0 50% 50% 0;
    background: linear-gradient(
      to right,
      transparent 0%,
      color-mix(in srgb, var(--edge) 45%, transparent) 40%,
      color-mix(in srgb, var(--mid) 75%, transparent) 85%,
      color-mix(in srgb, var(--hot) 80%, transparent) 100%
    );
    transform-origin: 0 50%;
    transform: translate(var(--from-x), var(--from-y)) rotate(var(--angle)) scaleX(0);
    opacity: 0;
    will-change: transform, opacity;
    animation: trail var(--flight-ms) ease-in forwards;
  }

  .ember {
    position: absolute;
    width: var(--size);
    height: var(--size);
    margin: calc(var(--size) / -2) 0 0 calc(var(--size) / -2);
    border-radius: 50%;
    background: var(--hot);
    box-shadow: 0 0 calc(var(--size) * 2) var(--mid);
    opacity: 0;
    will-change: transform, opacity;
    animation: ember var(--life) ease-out var(--delay) both;
  }

  .glow {
    display: none;
  }

  @keyframes flicker {
    from {
      transform: scale(0.96, 0.93);
    }
    to {
      transform: scale(1.03, 1.08);
    }
  }
  @keyframes sway {
    from {
      rotate: -4deg;
    }
    to {
      rotate: 4deg;
    }
  }
  @keyframes rise {
    0% {
      transform: translateY(8%) scale(0.9, 0.5);
      opacity: 0;
    }
    25% {
      opacity: 0.95;
    }
    100% {
      transform: translateY(-40%) scale(0.45, 1.25);
      opacity: 0;
    }
  }
  @keyframes pulse {
    from {
      transform: scale(0.88);
    }
    to {
      transform: scale(1.08);
    }
  }

  @keyframes trail {
    0% {
      transform: translate(var(--from-x), var(--from-y)) rotate(var(--angle)) scaleX(0);
      opacity: 0;
    }
    12% {
      opacity: 0.85;
    }
    80% {
      transform: translate(var(--from-x), var(--from-y)) rotate(var(--angle)) scaleX(1);
      opacity: 0.7;
    }
    100% {
      transform: translate(var(--from-x), var(--from-y)) rotate(var(--angle)) scaleX(1);
      opacity: 0;
    }
  }

  @keyframes ember {
    0% {
      transform: translate(0, 0) scale(1);
      opacity: 1;
    }
    100% {
      transform: translate(var(--ex), var(--ey)) scale(0.2);
      opacity: 0;
    }
  }

  @keyframes travel {
    0% {
      transform: translate(var(--from-x), var(--from-y)) scale(0.6);
      opacity: 0;
    }
    12% {
      opacity: 1;
    }
    80% {
      transform: translate(var(--to-x), var(--to-y)) scale(1.1);
      opacity: 1;
    }
    100% {
      transform: translate(var(--to-x), var(--to-y)) scale(1.4);
      opacity: 0;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .orb,
    .trail,
    .ember {
      display: none;
      animation: none;
    }

    .glow {
      display: block;
      position: absolute;
      left: var(--target-left);
      top: var(--target-top);
      width: var(--target-w);
      height: var(--target-h);
      background: radial-gradient(
        circle at center,
        color-mix(in srgb, var(--mid) 45%, transparent) 0%,
        color-mix(in srgb, var(--edge) 25%, transparent) 45%,
        transparent 75%
      );
      opacity: 0;
      animation: glow var(--glow-ms) ease-out forwards;
    }

    @keyframes glow {
      0% {
        opacity: 1;
      }
      100% {
        opacity: 0;
      }
    }
  }
</style>
