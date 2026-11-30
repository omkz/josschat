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

  let geometry = $state<string | null>(null);

  onMount(() => {
    const s = stage.getBoundingClientRect();
    const a = from.getBoundingClientRect();
    const b = to.getBoundingClientRect();
    const fromX = a.left - s.left + a.width / 2;
    const fromY = a.top - s.top + a.height / 2;
    const toX = b.left - s.left + b.width / 2;
    const toY = b.top - s.top + b.height / 2;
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
    style="{colors} {geometry} --flight-ms: {FIREBALL_FLIGHT_MS}ms; --glow-ms: {GLOW_MS}ms;"
  >
    <div class="orb"></div>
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
    border-radius: 50%;
    background: radial-gradient(
      circle,
      var(--hot) 0%,
      var(--hot) 18%,
      var(--mid) 45%,
      var(--edge) 68%,
      transparent 72%
    );
    box-shadow: 0 0 2rem 0.5rem color-mix(in srgb, var(--mid) 55%, transparent);
    opacity: 0;
    will-change: transform, opacity;
    animation: travel var(--flight-ms) ease-in forwards;
  }

  .glow {
    display: none;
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
    .orb {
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
