/**
 * Gesture_Engine: per-hand pose Hysteresis over classified hand landmarks,
 * loss grace, Active_Effect gating, Fireball candidate selection and
 * Shield/Fireball precedence (Requirements 5.1-5.19, 10.7-10.10).
 *
 * `stepGestures(state, input, now)` is a pure function: it reads no clock,
 * never mutates its arguments and returns a new state, the events emitted this
 * step and the Fireball candidate. Replaying the same inputs from the same
 * state yields the same result.
 *
 * Hysteresis. Each `TrackedHandId` owns an independent `poseHold` record per
 * scored pose. Hold durations are measured with each observation's own
 * `lastSeenAt`, not with `now`: an observation whose `lastSeenAt` is not newer
 * than the hand's last processed sample is a reused (stale) result and is
 * skipped, so it can never advance a hysteresis timer. This also makes hold
 * durations independent of the render frame rate.
 *
 * Active_Effect gating (5.9). Only the poses of the Active_Effect are stepped:
 * Ghost uses `victory`; Spell uses `openPalm`, `fist` and `shieldPose`;
 * Gesture_Mode (`gesture`) uses `openPalm`, `fist` and `victory` but never
 * `shieldPose` (M3.2 Requirement 1.2, 1.3); `null`
 * uses none. Holds of other poses are reset to inactive without events, because
 * the orchestrator resets the previous effect's reducers on a switch (7.3).
 *
 * Loss grace (5.6, 5.7). A hand counts as present while it appears in
 * `input.hands`, even with a stale observation: the Tracking_Engine lists a
 * hand only while its latest inference matched it. A hand with a record that
 * is absent from `input.hands` keeps its state unchanged while
 * `now - lastSampleAt <= GESTURE.LOSS_GRACE_MS`. Once that is exceeded, the
 * step emits one `gesture-end` per active pose of the Active_Effect, then one
 * `hand-lost`, and drops the record, so `hand-lost` is emitted exactly once per
 * loss. An observation older than the loss grace never creates a new record (a
 * re-delivered result of an already-lost hand). The Tracking_Engine expires
 * ids on the same grace measured from its first unmatched inference, which is
 * never earlier than `lastSampleAt`, so this engine reports a loss no later
 * than the Tracking_Engine forgets the id.
 *
 * Single `handLost` source: the orchestrator SHALL dispatch `handLost` to the
 * Fireball and Shield reducers only from this engine's `hand-lost` events. The
 * Tracking_Engine's `drainExpiredHandIds()` is not a second dispatch source; a
 * hand id it drops (expiry, pause, model release) disappears from
 * `input.hands` and is reported here after the grace. Both reducers ignore a
 * `handLost` for a hand they do not track, so a duplicate would be harmless,
 * but it is not needed.
 *
 * Fireball routing. Pose events are emitted for every visible hand, unfiltered
 * by the lock. The orchestrator forwards `openPalm`/`fist` events to the
 * Fireball reducer as follows:
 * - `fireballState === "idle"` (lock null): only an `openPalm` `gesture-start`
 *   whose `handId === result.fireballCandidate` (the summon, 5.8, 5.13);
 * - Gesture_Driven_Sequence (`fireballLock.sequenceKind === "gesture"`): only
 *   events whose `handId === fireballLock.lockedHandId` (5.15, 5.16);
 * - Manual_Sequence: none (5.19).
 * `shieldPose` events always go to the Shield reducer, `victory` events to the
 * Ghost reducer, and `hand-lost` to both Fireball and Shield.
 *
 * Fireball candidate (5.8, 5.13). `fireballCandidate` is non-null only when
 * Spell is active, the Fireball is idle and `fireballLock` is null. It is
 * chosen among the hands whose `openPalm` started in this step and that did not
 * hold the Shield_Pose before this step (10.9), by `selectFireballCandidate`:
 * most recent Locked_Hand (within the loss grace) → larger palm area → closer
 * to the horizontal centre → lower id. Selecting among starting hands (not all
 * visible hands) keeps an idle second hand from blocking a deliberate summon.
 *
 * Shield/Fireball precedence (5.18, 10.8-10.10). A Shield_Pose transition that
 * is not applied is deferred: the hold keeps its pending timer and the
 * transition fires on the first sample where it is no longer blocked, if the
 * pose is still held (or still released) continuously.
 * - Fireball summoned or charging in a Gesture_Driven_Sequence: Shield_Pose
 *   starts and ends on the Locked_Hand are deferred (10.8).
 * - Fireball idle and unlocked: when `shieldPose` and `openPalm` start in the
 *   same step on the same hand, the `shieldPose` start is deferred and only the
 *   `openPalm` start is emitted (10.10). This applies to every hand, so a
 *   hand's events never depend on other hands.
 * - A hand that held the Shield_Pose before this step (including one releasing
 *   it this step) is not a Fireball candidate (10.9, 5.18).
 * In every other Fireball state, Shield_Pose events from any hand pass (10.9).
 */
import type { FaceLandmarks, NormalizedPoint, TrackedHandId, TrackedHandObservation } from "../tracking/types";
import { GESTURE } from "./constants";
import { SCORED_POSES, scorePoses, type Pose, type PoseScores, type ScoredPose } from "./poseClassifier";

export type { Pose, ScoredPose } from "./poseClassifier";

/**
 * Hysteresis record for one pose on one hand.
 * - inactive, `pendingSince === null`: score below enter threshold at the last sample.
 * - inactive, `pendingSince !== null`: score at or above enter continuously since `pendingSince`.
 * - active, `pendingSince === null`: score at or above exit threshold at the last sample.
 * - active, `pendingSince !== null`: score below exit continuously since `pendingSince`.
 */
export interface PoseHold {
  readonly active: boolean;
  readonly pendingSince: number | null;
}

export interface HandGestureState {
  /** `lastSeenAt` of the last observation processed for this hand. */
  readonly lastSampleAt: number;
  readonly poseHold: Readonly<Record<ScoredPose, PoseHold>>;
}

/**
 * Memory of the last observed Locked_Hand, used only by candidate rule 1.
 * It is a copy of what `input.fireballLock` reported, not lock ownership.
 */
export interface RecentLock {
  readonly handId: TrackedHandId;
  /** `now` of the last step whose `fireballLock` named this hand. */
  readonly at: number;
}

export interface GestureState {
  readonly perHand: Readonly<Record<TrackedHandId, HandGestureState>>;
  readonly recentLock: RecentLock | null;
}

/** Mirror of the Fireball reducer's `FireballState`, declared here so gestures do not import effects. */
export type FireballStateSnapshot = "idle" | "summoned" | "charging" | "released" | "cooldown";

export interface GestureInput {
  /** This tick's tracked hands (0-2), sorted by ascending `handId`, from Tracking_Engine. */
  readonly hands: readonly TrackedHandObservation[];
  readonly face: FaceLandmarks | null;
  readonly activeEffect: "ghost" | "spell" | "gesture" | null;
  /** The Fireball reducer's `context.state` after the previous tick. */
  readonly fireballState: FireballStateSnapshot;
  /**
   * Read-only snapshot of the Fireball reducer's lock after the previous tick:
   * `null` when `sequenceKind === "none"`, otherwise `{ lockedHandId, sequenceKind }`
   * (`lockedHandId` is null for a Manual_Sequence). Never written by Gesture_Engine.
   */
  readonly fireballLock: {
    readonly lockedHandId: TrackedHandId | null;
    readonly sequenceKind: "gesture" | "manual";
  } | null;
  /** Camera frame width / height, used to measure landmark distances in one unit. Defaults to 1. */
  readonly frameAspect?: number;
}

export type GestureEvent =
  | { readonly type: "gesture-start"; readonly pose: Pose; readonly handId: TrackedHandId | "face"; readonly now: number }
  | { readonly type: "gesture-end"; readonly pose: Pose; readonly handId: TrackedHandId | "face"; readonly now: number }
  | { readonly type: "hand-lost"; readonly handId: TrackedHandId; readonly now: number };

export interface GestureStepResult {
  readonly state: GestureState;
  readonly events: readonly GestureEvent[];
  /**
   * The only hand whose `openPalm` `gesture-start` in this step may be forwarded
   * to the Fireball reducer as a summon; null if none (see module comment).
   */
  readonly fireballCandidate: TrackedHandId | null;
}

export interface HysteresisConfig {
  readonly enterThreshold: Readonly<Record<ScoredPose, number>>;
  readonly exitThreshold: Readonly<Record<ScoredPose, number>>;
  readonly minHoldMs: number;
  readonly exitHoldMs: number;
}

export const DEFAULT_HYSTERESIS_CONFIG: HysteresisConfig = {
  enterThreshold: GESTURE.ENTER_THRESHOLD,
  exitThreshold: GESTURE.EXIT_THRESHOLD,
  minHoldMs: GESTURE.MIN_HOLD_MS,
  exitHoldMs: GESTURE.EXIT_HOLD_MS,
};

export interface GestureEngine {
  step(state: GestureState, input: GestureInput, now: number): GestureStepResult;
}

/** Poses whose handlers run for each Active_Effect (Requirement 5.9). */
export const EFFECT_POSES: Readonly<Record<"ghost" | "spell" | "gesture" | "none", ReadonlySet<ScoredPose>>> = {
  ghost: new Set<ScoredPose>(["victory"]),
  spell: new Set<ScoredPose>(["openPalm", "fist", "shieldPose"]),
  gesture: new Set<ScoredPose>(["openPalm", "fist", "victory"]),
  none: new Set<ScoredPose>(),
};

const INACTIVE: PoseHold = Object.freeze({ active: false, pendingSince: null });
const EMPTY_EVENTS: readonly GestureEvent[] = Object.freeze([]);

function createHandState(): HandGestureState {
  return {
    lastSampleAt: -Infinity,
    poseHold: { openPalm: INACTIVE, fist: INACTIVE, victory: INACTIVE, shieldPose: INACTIVE },
  };
}

export function createGestureState(): GestureState {
  return { perHand: {}, recentLock: null };
}

export type PoseHoldTransition = "start" | "end" | null;

/**
 * One hysteresis sample for one pose. `t` is the observation timestamp and must
 * be strictly greater than the previous sample's. Returns the same `hold`
 * object when nothing changed.
 */
export function stepPoseHold(
  hold: PoseHold,
  score: number,
  t: number,
  enter: number,
  exit: number,
  minHoldMs: number,
  exitHoldMs: number,
): { hold: PoseHold; transition: PoseHoldTransition } {
  if (!hold.active) {
    if (!(score >= enter)) {
      return { hold: hold.pendingSince === null ? hold : INACTIVE, transition: null };
    }
    const since = hold.pendingSince ?? t;
    if (t - since >= minHoldMs) return { hold: { active: true, pendingSince: null }, transition: "start" };
    return { hold: hold.pendingSince === since ? hold : { active: false, pendingSince: since }, transition: null };
  }
  if (!(score < exit)) {
    return { hold: hold.pendingSince === null ? hold : { active: true, pendingSince: null }, transition: null };
  }
  const since = hold.pendingSince ?? t;
  if (t - since >= exitHoldMs) return { hold: INACTIVE, transition: "end" };
  return { hold: hold.pendingSince === since ? hold : { active: true, pendingSince: since }, transition: null };
}

/**
 * The hold after a transition is withheld: the pose keeps its previous
 * activity and its pending timer, so the transition fires on a later sample.
 */
function deferTransition(before: PoseHold, t: number): PoseHold {
  const since = before.pendingSince ?? t;
  return before.pendingSince === since ? before : { active: before.active, pendingSince: since };
}

/** Resets holds of poses outside the Active_Effect, silently. Returns `prev` if nothing changed. */
function gateHand(prev: HandGestureState, relevant: ReadonlySet<ScoredPose>): HandGestureState {
  let poseHold: Record<ScoredPose, PoseHold> | null = null;
  for (const pose of SCORED_POSES) {
    if (relevant.has(pose) || prev.poseHold[pose] === INACTIVE) continue;
    const hold = prev.poseHold[pose];
    if (!hold.active && hold.pendingSince === null) continue;
    poseHold ??= { ...prev.poseHold };
    poseHold[pose] = INACTIVE;
  }
  return poseHold === null ? prev : { lastSampleAt: prev.lastSampleAt, poseHold };
}

interface ShieldRule {
  /** This hand is the Locked_Hand of a summoned/charging Gesture_Driven_Sequence (10.8). */
  readonly lockedHand: boolean;
  /** Fireball idle and unlocked: a same-step `openPalm` start preempts a `shieldPose` start (10.10). */
  readonly idleUnlocked: boolean;
}

function stepHand(
  prev: HandGestureState,
  scores: PoseScores,
  t: number,
  config: HysteresisConfig,
  relevant: ReadonlySet<ScoredPose>,
  rule: ShieldRule,
  handId: TrackedHandId,
  now: number,
  events: GestureEvent[],
): { next: HandGestureState; openPalmStarted: boolean } {
  const holds: Record<ScoredPose, PoseHold> = { ...prev.poseHold };
  const transitions: Record<ScoredPose, PoseHoldTransition> = {
    openPalm: null,
    fist: null,
    victory: null,
    shieldPose: null,
  };
  for (const pose of SCORED_POSES) {
    if (!relevant.has(pose)) {
      holds[pose] = INACTIVE;
      continue;
    }
    const r = stepPoseHold(
      prev.poseHold[pose],
      scores[pose],
      t,
      config.enterThreshold[pose],
      config.exitThreshold[pose],
      config.minHoldMs,
      config.exitHoldMs,
    );
    holds[pose] = r.hold;
    transitions[pose] = r.transition;
  }

  const shield = transitions.shieldPose;
  if (
    shield !== null &&
    (rule.lockedHand || (rule.idleUnlocked && shield === "start" && transitions.openPalm === "start"))
  ) {
    holds.shieldPose = deferTransition(prev.poseHold.shieldPose, t);
    transitions.shieldPose = null;
  }

  // Ends are emitted before starts so a reducer sees one pose release before the next begins.
  for (const pose of SCORED_POSES) {
    if (transitions[pose] === "end") events.push({ type: "gesture-end", pose, handId, now });
  }
  for (const pose of SCORED_POSES) {
    if (transitions[pose] === "start") events.push({ type: "gesture-start", pose, handId, now });
  }

  let changed = false;
  for (const pose of SCORED_POSES) {
    if (holds[pose] !== prev.poseHold[pose]) {
      changed = true;
      break;
    }
  }
  return {
    next: { lastSampleAt: t, poseHold: changed ? holds : prev.poseHold },
    openPalmStarted: transitions.openPalm === "start",
  };
}

const WRIST = 0;
const MIDDLE_MCP = 9;

/** Squared, aspect-corrected wrist to middle-MCP distance; `-Infinity` if unusable. */
function palmArea(points: readonly NormalizedPoint[], aspect: number): number {
  const w = points[WRIST];
  const m = points[MIDDLE_MCP];
  if (!w || !m) return -Infinity;
  const dx = (w.x - m.x) * aspect;
  const dy = w.y - m.y;
  const area = dx * dx + dy * dy;
  return Number.isFinite(area) ? area : -Infinity;
}

/** `|palmCentreX - 0.5|` in normalized unmirrored space; `Infinity` if unusable. */
function centreOffset(points: readonly NormalizedPoint[]): number {
  const w = points[WRIST];
  const m = points[MIDDLE_MCP];
  if (!w || !m) return Infinity;
  const off = Math.abs((w.x + m.x) / 2 - 0.5);
  return Number.isFinite(off) ? off : Infinity;
}

/**
 * Deterministic candidate selection policy (design "Hand identity and
 * candidate selection", rules 1-4), applied to `hands` in this order:
 * 1. the hand that was the Locked_Hand most recently, if `recentLock` is within
 *    `GESTURE.LOSS_GRACE_MS` of `now`;
 * 2. the larger palm area (squared wrist to middle-MCP distance of `smoothed`);
 * 3. the smaller `|palm centre x - 0.5|`;
 * 4. the lower `handId`.
 * Returns null for an empty list. Handedness score is deliberately unused.
 */
export function selectFireballCandidate(
  hands: readonly TrackedHandObservation[],
  recentLock: RecentLock | null,
  now: number,
  frameAspect = 1,
): TrackedHandId | null {
  if (hands.length === 0) return null;
  if (recentLock !== null && now - recentLock.at <= GESTURE.LOSS_GRACE_MS) {
    if (hands.some((h) => h.handId === recentLock.handId)) return recentLock.handId;
  }
  const aspect = frameAspect > 0 && Number.isFinite(frameAspect) ? frameAspect : 1;
  let best = hands[0]!;
  let bestArea = palmArea(best.smoothed, aspect);
  let bestOffset = centreOffset(best.smoothed);
  for (let i = 1; i < hands.length; i++) {
    const h = hands[i]!;
    const area = palmArea(h.smoothed, aspect);
    const offset = centreOffset(h.smoothed);
    const better =
      area !== bestArea ? area > bestArea : offset !== bestOffset ? offset < bestOffset : h.handId < best.handId;
    if (better) {
      best = h;
      bestArea = area;
      bestOffset = offset;
    }
  }
  return best.handId;
}

function isPresent(hands: readonly TrackedHandObservation[], handId: TrackedHandId): boolean {
  for (const h of hands) if (h.handId === handId) return true;
  return false;
}

/**
 * Advances the gesture state by one tick. Event order: first the hands lost
 * this step, ascending by id (their `gesture-end` events in `SCORED_POSES`
 * order, then `hand-lost`); then the present hands in input order, each with
 * ends before starts in `SCORED_POSES` order. Each event carries the step's `now`.
 */
export function stepGestures(
  state: GestureState,
  input: GestureInput,
  now: number,
  config: HysteresisConfig = DEFAULT_HYSTERESIS_CONFIG,
): GestureStepResult {
  const relevant = EFFECT_POSES[input.activeEffect ?? "none"];
  const lock = input.fireballLock;
  const sequenceActive = input.fireballState === "summoned" || input.fireballState === "charging";
  const lockedHandId = sequenceActive && lock?.sequenceKind === "gesture" ? lock.lockedHandId : null;
  const idleUnlocked = input.fireballState === "idle" && lock === null;
  const summonPossible = idleUnlocked && (input.activeEffect === "spell" || input.activeEffect === "gesture");

  let perHand: Record<TrackedHandId, HandGestureState> | null = null;
  const writable = (): Record<TrackedHandId, HandGestureState> => (perHand ??= { ...state.perHand });
  const events: GestureEvent[] = [];

  // 1. Absent hands: keep within the loss grace, otherwise end and drop (5.6, 5.7).
  for (const key of Object.keys(state.perHand)) {
    const handId = Number(key);
    if (isPresent(input.hands, handId)) continue;
    const rec = state.perHand[handId]!;
    if (now - rec.lastSampleAt > GESTURE.LOSS_GRACE_MS) {
      for (const pose of SCORED_POSES) {
        if (relevant.has(pose) && rec.poseHold[pose].active) events.push({ type: "gesture-end", pose, handId, now });
      }
      events.push({ type: "hand-lost", handId, now });
      delete writable()[handId];
    } else {
      const gated = gateHand(rec, relevant);
      if (gated !== rec) writable()[handId] = gated;
    }
  }

  // 2. Present hands, in input order.
  let starters: TrackedHandObservation[] | null = null;
  for (const hand of input.hands) {
    const current = perHand ?? state.perHand;
    const t = hand.lastSeenAt;
    const existing = current[hand.handId];
    if (existing === undefined && !(now - t <= GESTURE.LOSS_GRACE_MS)) continue;
    const prev = existing ?? createHandState();
    // Stale (reused) or out-of-order observation: never advances timers.
    if (!(t > prev.lastSampleAt)) {
      const gated = gateHand(prev, relevant);
      if (gated !== prev) writable()[hand.handId] = gated;
      continue;
    }
    const scores = scorePoses(hand.smoothed, input.frameAspect);
    const rule: ShieldRule = { lockedHand: lockedHandId === hand.handId, idleUnlocked };
    const r = stepHand(prev, scores, t, config, relevant, rule, hand.handId, now, events);
    writable()[hand.handId] = r.next;
    if (summonPossible && r.openPalmStarted && !prev.poseHold.shieldPose.active) (starters ??= []).push(hand);
  }

  // 3. Fireball candidate, only while no sequence is active (5.8, 5.13).
  const fireballCandidate =
    starters === null ? null : selectFireballCandidate(starters, state.recentLock, now, input.frameAspect);

  // 4. Remember the Locked_Hand for candidate rule 1.
  let recentLock = state.recentLock;
  if (lock?.sequenceKind === "gesture" && lock.lockedHandId !== null) {
    if (recentLock === null || recentLock.handId !== lock.lockedHandId || recentLock.at !== now) {
      recentLock = { handId: lock.lockedHandId, at: now };
    }
  }

  return {
    state: perHand === null && recentLock === state.recentLock ? state : { perHand: perHand ?? state.perHand, recentLock },
    events: events.length === 0 ? EMPTY_EVENTS : events,
    fireballCandidate,
  };
}

/**
 * Gesture part of the Timing_Baseline reset on resume after the Paused_State
 * (Requirements 6.11, 6.13). Ends every tracked hand at once, with the same
 * events and order as the loss path of `stepGestures`: ascending by id, one
 * `gesture-end` per active pose of the Active_Effect, then one `hand-lost`.
 * The returned state is empty, so every pending hold timer is discarded (a
 * pose held across the pause must be held again for the full minimum hold
 * before it starts) and the recent-lock memory is cleared. The step emits no
 * `gesture-start` and has no Fireball candidate.
 *
 * Routing these events through the normal Fireball routing cancels a
 * Gesture_Driven_Sequence and lowers a gesture-raised Shield; a
 * Manual_Sequence and a manually raised Shield ignore them.
 */
export function flushGesturesOnResume(
  state: GestureState,
  activeEffect: GestureInput["activeEffect"],
  now: number,
): GestureStepResult {
  const relevant = EFFECT_POSES[activeEffect ?? "none"];
  const events: GestureEvent[] = [];
  const ids = Object.keys(state.perHand)
    .map(Number)
    .sort((a, b) => a - b);
  for (const handId of ids) {
    const rec = state.perHand[handId]!;
    for (const pose of SCORED_POSES) {
      if (relevant.has(pose) && rec.poseHold[pose].active) events.push({ type: "gesture-end", pose, handId, now });
    }
    events.push({ type: "hand-lost", handId, now });
  }
  const empty = ids.length === 0 && state.recentLock === null;
  return {
    state: empty ? state : createGestureState(),
    events: events.length === 0 ? EMPTY_EVENTS : events,
    fireballCandidate: null,
  };
}

export const gestureEngine: GestureEngine = { step: (state, input, now) => stepGestures(state, input, now) };
