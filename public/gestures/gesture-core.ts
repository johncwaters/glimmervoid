import type { ResolvedDashboardShortcut } from '../shortcuts-core.ts';
import type { HandReading, HandSighting, Pose } from './gesture-types.ts';

const POSE_SETTLE_MS = 80;
const TRACKING_GAP_MS = 300;
const HAND_LOST_GRACE_MS = 1000;
const ATTENTIVE_FRAMES_PER_SECOND = 20;
const RESTING_FRAMES_PER_SECOND = 4;
const PALM_WIDTHS_PER_ROW = 0.8;
const FLICK_WINDOW_MS = 300;
const FLICK_MIN_PALM_WIDTHS = 1.5;
const FLICK_MIN_PALM_WIDTHS_PER_SECOND = 9;
const FLICK_MIN_SIDEWAYS_RATIO = 2;

type GesturePhase = 'off' | 'starting' | 'idle' | 'engaged' | 'grabbing' | 'dictating' | 'carrying' | 'failed';

interface Grip {
  anchorY: number;
  lastFistY: number;
  palmWidth: number;
}

interface TrackedPoint {
  x: number;
  y: number;
  atMs: number;
}

export interface GestureState {
  phase: GesturePhase;
  heldPose: Pose | null;
  heldForMs: number;
  hasActedOnHold: boolean;
  candidateSinceMs: number | null;
  shownPose: Pose | null;
  lastFrameAtMs: number;
  heldPoseLastShownMs: number;
  handLastSeenMs: number;
  grip: Grip | null;
  recentPath: readonly TrackedPoint[];
}

export type GestureEvent =
  | { kind: 'frame'; reading: HandReading; isBlocked: boolean; hasParkedWords: boolean }
  | { kind: 'switched-on' | 'ready' | 'trouble' | 'dictation-ended' | 'nothing-heard' | 'tab-hidden' | 'switched-off' };

export type GestureEffect =
  | { kind: 'shortcut'; shortcut: ResolvedDashboardShortcut }
  | { kind: 'aim'; step: -1 | 1 }
  | { kind: 'start-aiming' | 'cancel-aim' | 'open-aimed' | 'start-dictation' | 'finish-dictation' | 'pick-up-words' | 'deliver-words' | 'park-words' | 'discard-words' };

type FrameEvent = Extract<GestureEvent, { kind: 'frame' }>;

interface GestureStep {
  state: GestureState;
  effects: readonly GestureEffect[];
}

interface PoseOutcome {
  holdMs: number;
  phase: GesturePhase;
  effects: readonly GestureEffect[];
}

const POSE_OUTCOMES_BY_PHASE: Partial<Record<GesturePhase, Partial<Record<Pose, PoseOutcome>>>> = {
  idle: {
    palm: { holdMs: 800, phase: 'engaged', effects: [] },
  },
  engaged: {
    point: { holdMs: 500, phase: 'engaged', effects: [{ kind: 'shortcut', shortcut: { action: 'next-attention', step: 0 } }] },
    victory: { holdMs: 500, phase: 'dictating', effects: [{ kind: 'start-dictation' }] },
    fist: { holdMs: 350, phase: 'grabbing', effects: [{ kind: 'start-aiming' }] },
  },
  grabbing: {
    palm: { holdMs: 0, phase: 'engaged', effects: [{ kind: 'open-aimed' }] },
  },
  dictating: {
    victory: { holdMs: 500, phase: 'dictating', effects: [{ kind: 'finish-dictation' }] },
    fist: { holdMs: 350, phase: 'carrying', effects: [{ kind: 'pick-up-words' }] },
  },
  carrying: {
    palm: { holdMs: 0, phase: 'engaged', effects: [{ kind: 'deliver-words' }] },
  },
};

const PICK_UP_PARKED_WORDS: PoseOutcome = { holdMs: 350, phase: 'carrying', effects: [{ kind: 'pick-up-words' }] };

const EFFECTS_OF_LETTING_GO: Partial<Record<GesturePhase, readonly GestureEffect[]>> = {
  grabbing: [{ kind: 'cancel-aim' }],
  dictating: [{ kind: 'park-words' }],
  carrying: [{ kind: 'cancel-aim' }, { kind: 'park-words' }],
};

export const GESTURES_OFF: GestureState = {
  phase: 'off',
  heldPose: null,
  heldForMs: 0,
  hasActedOnHold: false,
  candidateSinceMs: null,
  shownPose: null,
  lastFrameAtMs: -Infinity,
  heldPoseLastShownMs: -Infinity,
  handLastSeenMs: -Infinity,
  grip: null,
  recentPath: [],
};

export function isCameraWanted({ phase }: GestureState): boolean {
  return phase !== 'off' && phase !== 'failed';
}

function isHandLost({ lastFrameAtMs, handLastSeenMs }: GestureState): boolean {
  return handLastSeenMs === -Infinity || lastFrameAtMs - handLastSeenMs >= HAND_LOST_GRACE_MS;
}

export function framesPerSecondFor(state: GestureState): number {
  return state.phase === 'dictating' || !isHandLost(state) ? ATTENTIVE_FRAMES_PER_SECOND : RESTING_FRAMES_PER_SECOND;
}

export function isMovingWithFist({ phase }: Pick<GestureState, 'phase'>): boolean {
  return phase === 'grabbing' || phase === 'carrying';
}

export function holdMsOfHeldPose({ phase, heldPose }: Pick<GestureState, 'phase' | 'heldPose'>): number | null {
  if (heldPose === null) return null;
  return POSE_OUTCOMES_BY_PHASE[phase]?.[heldPose]?.holdMs ?? null;
}

function unchanged(state: GestureState): GestureStep {
  return { state, effects: [] };
}

function letGoInto(state: GestureState, phase: GesturePhase): GestureStep {
  return { state: { ...state, phase, grip: null, recentPath: [] }, effects: EFFECTS_OF_LETTING_GO[state.phase] ?? [] };
}

function stopWith(state: GestureState, phase: 'off' | 'failed'): GestureStep {
  return { state: { ...GESTURES_OFF, phase }, effects: EFFECTS_OF_LETTING_GO[state.phase] ?? [] };
}

function countedPoseOf(phase: GesturePhase, hand: HandSighting | null): Pose | null {
  if (!hand) return null;
  return phase === 'idle' && hand.pose === 'palm' && !hand.isRaised ? null : hand.pose;
}

function withHeldPose(state: GestureState, shownPose: Pose | null, atMs: number): GestureState {
  const sinceLastFrameMs = atMs - state.lastFrameAtMs;
  const isUnbroken = shownPose === state.shownPose && sinceLastFrameMs < TRACKING_GAP_MS;
  if (shownPose !== null && shownPose === state.heldPose) {
    return { ...state, shownPose, candidateSinceMs: null, heldPoseLastShownMs: atMs, heldForMs: state.heldForMs + (isUnbroken ? sinceLastFrameMs : 0) };
  }
  const sinceMs = isUnbroken ? state.candidateSinceMs ?? atMs : atMs;
  if (shownPose !== null && atMs - sinceMs >= POSE_SETTLE_MS) {
    return { ...state, shownPose, candidateSinceMs: null, heldPose: shownPose, heldPoseLastShownMs: atMs, heldForMs: atMs - sinceMs, hasActedOnHold: false };
  }
  const seen = { ...state, shownPose, candidateSinceMs: shownPose === null ? null : sinceMs };
  if (state.heldPose === null || atMs - state.heldPoseLastShownMs < TRACKING_GAP_MS) return seen;
  return { ...seen, heldPose: null, heldForMs: 0, hasActedOnHold: false };
}

function pathWith(path: readonly TrackedPoint[], hand: HandSighting | null, atMs: number): readonly TrackedPoint[] {
  const recentPath = path.filter((earlier) => atMs - earlier.atMs <= FLICK_WINDOW_MS);
  return hand ? [...recentPath, { x: hand.x, y: hand.y, atMs }] : recentPath;
}

function withReading(state: GestureState, { hand, atMs }: HandReading): GestureState {
  return {
    ...withHeldPose(state, countedPoseOf(state.phase, hand), atMs),
    lastFrameAtMs: atMs,
    handLastSeenMs: hand ? atMs : state.handLastSeenMs,
    recentPath: pathWith(state.recentPath, hand, atMs),
  };
}

function isFlicking({ recentPath, grip }: GestureState): boolean {
  const latest = recentPath.at(-1);
  if (!latest || !grip) return false;
  return recentPath.some((earlier) => {
    const sidewaysWidths = Math.abs(latest.x - earlier.x) / grip.palmWidth;
    const verticalWidths = Math.abs(latest.y - earlier.y) / grip.palmWidth;
    const elapsedSeconds = (latest.atMs - earlier.atMs) / 1000;
    return sidewaysWidths >= FLICK_MIN_PALM_WIDTHS
      && sidewaysWidths >= FLICK_MIN_SIDEWAYS_RATIO * verticalWidths
      && sidewaysWidths >= FLICK_MIN_PALM_WIDTHS_PER_SECOND * elapsedSeconds;
  });
}

function moveGrip(state: GestureState, hand: HandSighting | null, hadFistLastFrame: boolean): GestureStep {
  if (!state.grip || !hand || hand.pose !== 'fist') return unchanged(state);
  const { anchorY, lastFistY, palmWidth } = state.grip;
  if (!hadFistLastFrame) return unchanged({ ...state, grip: { anchorY: anchorY + hand.y - lastFistY, lastFistY: hand.y, palmWidth } });
  const rowHeight = palmWidth * PALM_WIDTHS_PER_ROW;
  const crossedRows = Math.trunc((hand.y - anchorY) / rowHeight);
  const step: GestureEffect = { kind: 'aim', step: crossedRows < 0 ? -1 : 1 };
  return {
    state: { ...state, grip: { anchorY: anchorY + crossedRows * rowHeight, lastFistY: hand.y, palmWidth } },
    effects: Array.from({ length: Math.abs(crossedRows) }, () => step),
  };
}

function outcomeOf(state: GestureState, hasParkedWords: boolean): PoseOutcome | undefined {
  if (state.heldPose === null || state.hasActedOnHold || state.shownPose !== state.heldPose) return undefined;
  const isPickingUp = state.phase === 'engaged' && state.heldPose === 'fist' && hasParkedWords;
  const outcome = isPickingUp ? PICK_UP_PARKED_WORDS : POSE_OUTCOMES_BY_PHASE[state.phase]?.[state.heldPose];
  return outcome && state.heldForMs >= outcome.holdMs ? outcome : undefined;
}

function gripFrom(hand: HandSighting | null): Grip | null {
  return hand && { anchorY: hand.y, lastFistY: hand.y, palmWidth: hand.palmWidth };
}

function advanceFrame(state: GestureState, { reading, isBlocked, hasParkedWords }: FrameEvent): GestureStep {
  if (state.phase === 'off' || state.phase === 'starting' || state.phase === 'failed') return unchanged(state);
  const seen = withReading(state, reading);
  if (seen.phase !== 'idle' && seen.phase !== 'dictating' && isHandLost(seen)) return letGoInto(seen, 'idle');
  if (isBlocked) {
    const spent = { ...seen, hasActedOnHold: seen.heldPose !== null };
    return isMovingWithFist(spent) ? letGoInto(spent, 'engaged') : unchanged(spent);
  }
  if (seen.phase === 'carrying' && isFlicking(seen)) return letGoInto({ ...seen, hasActedOnHold: true }, 'idle');
  const outcome = outcomeOf(seen, hasParkedWords);
  if (!outcome) return moveGrip(seen, reading.hand, state.shownPose === 'fist');
  const grip = isMovingWithFist(outcome) ? gripFrom(reading.hand) : null;
  return { state: { ...seen, phase: outcome.phase, hasActedOnHold: true, grip, recentPath: [] }, effects: outcome.effects };
}

export function advanceGesture(state: GestureState, event: GestureEvent): GestureStep {
  switch (event.kind) {
    case 'frame':
      return advanceFrame(state, event);
    case 'switched-on':
      return unchanged(state.phase === 'off' ? { ...GESTURES_OFF, phase: 'starting' } : state);
    case 'ready':
      return unchanged(state.phase === 'starting' ? { ...state, phase: 'idle' } : state);
    case 'dictation-ended':
      return unchanged(state.phase === 'dictating' ? { ...state, phase: 'idle' } : state);
    case 'nothing-heard':
      return state.phase === 'carrying' ? { state: { ...state, phase: 'engaged', grip: null }, effects: [{ kind: 'cancel-aim' }] } : unchanged(state);
    case 'trouble':
      return state.phase === 'off' ? unchanged(state) : stopWith(state, 'failed');
    case 'tab-hidden':
      return stopWith(state, 'off');
    case 'switched-off':
      return { state: GESTURES_OFF, effects: [...stopWith(state, 'off').effects, { kind: 'discard-words' }] };
  }
}
