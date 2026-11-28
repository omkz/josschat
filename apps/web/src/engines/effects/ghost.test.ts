import { describe, expect, it } from 'vitest';
import { GHOST, INITIAL_GHOST_CONTEXT, reduceGhost, type GhostAction, type GhostContext } from './ghost';

const start = (handId: number, now: number): GhostAction => ({ type: 'gesture', pose: 'victory', handId, phase: 'start', now });
const end = (handId: number, now: number): GhostAction => ({ type: 'gesture', pose: 'victory', handId, phase: 'end', now });
const toggle = (now: number): GhostAction => ({ type: 'fallback', action: 'toggle', now });
const returnToNeutral = (now: number): GhostAction => ({ type: 'fallback', action: 'returnToNeutral', now });
const handLost = (handId: number, now: number): GhostAction => ({ type: 'handLost', handId, now });

function run(actions: GhostAction[], from: GhostContext = INITIAL_GHOST_CONTEXT) {
  return actions.reduce((ctx, action) => reduceGhost(ctx, action).context, from);
}

describe('reduceGhost (sanity)', () => {
  it('toggles to transformed on a victory start and back after the pose ends and cooldown elapses', () => {
    const transformed = run([start(0, 1000)]);
    expect(transformed.state).toBe('transformed');
    expect(transformed.awaitingPoseRelease).toBe(true);

    const neutral = run([end(0, 1100), start(0, 1000 + GHOST.TOGGLE_COOLDOWN_MS)], transformed);
    expect(neutral.state).toBe('neutral');
  });

  it('does not retrigger while the pose is held after a manual toggle', () => {
    const held = run([start(0, 1000)]); // transformed by gesture, pose still held
    const manual = reduceGhost(held, toggle(1000 + GHOST.TOGGLE_COOLDOWN_MS));
    expect(manual.accepted).toBe(true);
    expect(manual.context.state).toBe('neutral');
    expect(manual.context.awaitingPoseRelease).toBe(true);

    // Another hand starting victory while hand 0 is still held is rejected unchanged.
    const second = reduceGhost(manual.context, start(1, 5000));
    expect(second.accepted).toBe(false);
    expect(second.context).toBe(manual.context);
  });

  it('rejects a toggle within the cooldown and leaves the context unchanged', () => {
    const transformed = reduceGhost(INITIAL_GHOST_CONTEXT, toggle(1000)).context;
    const early = reduceGhost(transformed, toggle(1000 + GHOST.TOGGLE_COOLDOWN_MS - 1));
    expect(early.accepted).toBe(false);
    expect(early.context).toBe(transformed);
  });

  it('returns to neutral without cooldown and rejects it when already neutral', () => {
    const transformed = reduceGhost(INITIAL_GHOST_CONTEXT, toggle(1000)).context;
    const back = reduceGhost(transformed, returnToNeutral(1001));
    expect(back.accepted).toBe(true);
    expect(back.context.state).toBe('neutral');

    const again = reduceGhost(back.context, returnToNeutral(2000));
    expect(again.accepted).toBe(false);
    expect(again.context).toBe(back.context);
  });

  it('resets to the initial neutral context on deactivate or camera stop', () => {
    const transformed = run([start(0, 1000)]);
    for (const reason of ['effectDeactivated', 'cameraStopped'] as const) {
      const result = reduceGhost(transformed, { type: 'reset', reason, now: 1200 });
      expect(result.accepted).toBe(true);
      expect(result.context).toEqual(INITIAL_GHOST_CONTEXT);
    }
  });
});

describe('reduceGhost: invalid-action rejection (11.9)', () => {
  const transformedHeld = run([start(0, 1000)]); // hand 0 still holds victory
  const transformedReleased = run([start(0, 1000), end(0, 1100)]);

  const fixtures: Array<[string, GhostContext, GhostAction]> = [
    ['victory end from a hand that never started', INITIAL_GHOST_CONTEXT, end(0, 10)],
    ['handLost for a hand not holding victory', INITIAL_GHOST_CONTEXT, handLost(3, 10)],
    ['returnToNeutral while neutral', INITIAL_GHOST_CONTEXT, returnToNeutral(10)],
    ['duplicate start from a hand already holding victory', transformedHeld, start(0, 5000)],
    ['start while another pose is still held after a toggle', transformedHeld, start(1, 5000)],
    ['gesture start inside the toggle cooldown', transformedReleased, start(0, 1000 + GHOST.TOGGLE_COOLDOWN_MS - 1)],
    ['fallback toggle inside the toggle cooldown', transformedReleased, toggle(1000 + GHOST.TOGGLE_COOLDOWN_MS - 1)],
    ['negative hand id', INITIAL_GHOST_CONTEXT, start(-1, 10)],
    ['non-integer hand id', INITIAL_GHOST_CONTEXT, start(1.5, 10)],
    ['non-finite now', INITIAL_GHOST_CONTEXT, toggle(Number.NaN)],
  ];

  it.each(fixtures)('rejects %s and returns the same context', (_name, context, action) => {
    const snapshot = structuredClone(context);
    const result = reduceGhost(context, action);
    expect(result.accepted).toBe(false);
    expect(result.context).toBe(context);
    expect(context).toEqual(snapshot);
  });
});

describe('reduceGhost: ordering and gesture-end handling (11.8, 11.10, 11.11)', () => {
  it('processes actions one at a time in arrival order', () => {
    const cooldown = GHOST.TOGGLE_COOLDOWN_MS;
    // toggle then returnToNeutral: both accepted, ends neutral.
    const a = [toggle(0), returnToNeutral(1)];
    // returnToNeutral first is rejected (still neutral), then toggle transforms.
    const b = [returnToNeutral(0), toggle(1)];
    const accepted = (actions: GhostAction[]) => {
      let ctx = INITIAL_GHOST_CONTEXT;
      return actions.map((action) => {
        const r = reduceGhost(ctx, action);
        ctx = r.context;
        return [r.accepted, ctx.state] as const;
      });
    };
    expect(accepted(a)).toEqual([[true, 'transformed'], [true, 'neutral']]);
    expect(accepted(b)).toEqual([[false, 'neutral'], [true, 'transformed']]);
    expect(run([toggle(0), toggle(cooldown)]).state).toBe('neutral');
  });

  it('a victory end after a manual toggle leaves the manual result unchanged and clears the latch', () => {
    const held = run([start(0, 1000)]);
    const manual = reduceGhost(held, toggle(1000 + GHOST.TOGGLE_COOLDOWN_MS)).context;
    const released = reduceGhost(manual, end(0, 2000));
    expect(released.accepted).toBe(true);
    expect(released.context.state).toBe('neutral');
    expect(released.context.lastTransitionBy).toBe('manual');
    expect(released.context.awaitingPoseRelease).toBe(false);
  });

  it('a held pose cannot retrigger until it ends and starts again', () => {
    const held = run([start(0, 1000)]);
    const manual = reduceGhost(held, toggle(1000 + GHOST.TOGGLE_COOLDOWN_MS)).context;
    // While hand 0 is held, no start from it can reach the reducer as a new edge; a
    // repeated start is rejected.
    expect(reduceGhost(manual, start(0, 9000)).accepted).toBe(false);
    const again = run([end(0, 9000), start(0, 9001)], manual);
    expect(again.state).toBe('transformed');
    expect(again.lastTransitionBy).toBe('gesture');
  });

  it('handLost of the held hand clears the latch like a pose end', () => {
    const held = run([start(0, 1000)]);
    const lost = reduceGhost(held, handLost(0, 1100));
    expect(lost.accepted).toBe(true);
    expect(lost.context.state).toBe('transformed');
    expect(lost.context.awaitingPoseRelease).toBe(false);
  });

  it('returnToNeutral works while a pose is held and ignores the toggle cooldown (8.6)', () => {
    const held = run([start(0, 1000)]);
    const back = reduceGhost(held, returnToNeutral(1001));
    expect(back.accepted).toBe(true);
    expect(back.context.state).toBe('neutral');
  });
});
