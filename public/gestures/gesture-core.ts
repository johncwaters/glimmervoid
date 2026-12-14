import type { ResolvedDashboardShortcut } from '../shortcuts-core.ts';
import type { TerminalPromptAnswer } from '#shared/contracts/terminal-prompt.ts';
import type { HandReading, HandSighting, Pose, WaitingPrompt } from './gesture-types.ts';
import { gripFrom, keepHolding, noteOpening, steadyPlaceOf, stepBackToSettledRow, withLatestPlace } from './grip-core.ts';
import type { Grip, ListRoom, TrackedPoint } from './grip-core.ts';

const POSE_SETTLE_MS = 80;
const TRACKING_GAP_MS = 300;
const HAND_LOST_GRACE_MS = 1000;
const ATTENTIVE_FRAMES_PER_SECOND = 20;
const RESTING_FRAMES_PER_SECOND = 4;
const LOWERING_PALM_WIDTHS_PER_SECOND = 3;
const LOWERING_WINDOW_MS = 150;
const FLICK_WINDOW_MS = 300;
const FLICK_MIN_PALM_WIDTHS = 1.5;
const FLICK_MIN_PALM_WIDTHS_PER_SECOND = 9;
const FLICK_MIN_SIDEWAYS_RATIO = 2;
const THUMB_HOLD_MS = 800;

type GesturePhase = 'off' | 'starting' | 'idle' | 'engaged' | 'grabbing' | 'dictating' | 'carrying' | 'failed';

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
  waitingPrompt: WaitingPrompt | null;
  grip: Grip | null;
  recentPlaces: readonly TrackedPoint[];
  recentPath: readonly TrackedPoint[];
}

export type GestureEvent =
  | { kind: 'frame'; reading: HandReading; isBlocked: boolean; hasParkedWords: boolean; room: ListRoom; waitingPrompt: WaitingPrompt | null }
  | { kind: 'switched-on' | 'ready' | 'trouble' | 'dictation-ended' | 'nothing-heard' | 'tab-hidden' | 'switched-off' };

export type GestureEffect =
  | { kind: 'shortcut'; shortcut: ResolvedDashboardShortcut }
  | { kind: 'aim' | 'settle-aim'; step: number }
  | { kind: 'answer-prompt'; promptId: string; answer: TerminalPromptAnswer }
  | { kind: 'ask-by-hand' | 'start-aiming' | 'cancel-aim' | 'open-aimed' | 'start-dictation' | 'finish-dictation' | 'pick-up-words' | 'deliver-words' | 'park-words' | 'discard-words' };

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
    'point-right': { holdMs: 500, phase: 'engaged', effects: [{ kind: 'shortcut', shortcut: { action: 'next-attention', step: 0 } }] },
    phone: { holdMs: 500, phase: 'dictating', effects: [{ kind: 'start-dictation' }] },
    pinch: { holdMs: 250, phase: 'grabbing', effects: [{ kind: 'start-aiming' }] },
  },
  grabbing: {
    palm: { holdMs: 0, phase: 'engaged', effects: [{ kind: 'open-aimed' }] },
  },
  dictating: {
    phone: { holdMs: 500, phase: 'dictating', effects: [{ kind: 'finish-dictation' }] },
    fist: { holdMs: 350, phase: 'carrying', effects: [{ kind: 'pick-up-words' }] },
  },
  carrying: {
    palm: { holdMs: 0, phase: 'engaged', effects: [{ kind: 'deliver-words' }] },
  },
};

const GRIP_POSE_BY_PHASE: Partial<Record<GesturePhase, Pose>> = { grabbing: 'pinch', carrying: 'fist' };

const ANSWER_BY_THUMB: Partial<Record<Pose, TerminalPromptAnswer>> = { 'thumb-up': { kind: 'approve' }, 'thumb-down': { kind: 'deny' } };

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
  waitingPrompt: null,
  grip: null,
  recentPlaces: [],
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

export function gripPoseOf({ phase }: Pick<GestureState, 'phase'>): Pose | null {
  return GRIP_POSE_BY_PHASE[phase] ?? null;
}

function thumbOutcomeOf(thumbAnswer: TerminalPromptAnswer, waitingPrompt: WaitingPrompt | null): PoseOutcome | undefined {
  if (waitingPrompt === null) return undefined;
  const isPermission = waitingPrompt !== 'by-hand' && waitingPrompt.kind === 'permission';
  return { holdMs: THUMB_HOLD_MS, phase: 'engaged', effects: [isPermission ? { kind: 'answer-prompt', promptId: waitingPrompt.promptId, answer: thumbAnswer } : { kind: 'ask-by-hand' }] };
}

export function outcomeOfHeldPose({ phase, heldPose, waitingPrompt }: Pick<GestureState, 'phase' | 'heldPose' | 'waitingPrompt'>, hasParkedWords: boolean): PoseOutcome | undefined {
  if (heldPose === null) return undefined;
  const thumbAnswer = ANSWER_BY_THUMB[heldPose];
  if (phase === 'engaged' && thumbAnswer) return thumbOutcomeOf(thumbAnswer, waitingPrompt);
  if (phase === 'engaged' && heldPose === 'fist' && hasParkedWords) return PICK_UP_PARKED_WORDS;
  return POSE_OUTCOMES_BY_PHASE[phase]?.[heldPose];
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

function isLowering(path: readonly TrackedPoint[], { y, palmWidth }: HandSighting, atMs: number): boolean {
  const earlier = path.find((point) => atMs - point.atMs <= LOWERING_WINDOW_MS);
  return earlier !== undefined && (y - earlier.y) / palmWidth > LOWERING_PALM_WIDTHS_PER_SECOND * (atMs - earlier.atMs) / 1000;
}

function countedPoseOf({ phase, recentPath }: GestureState, hand: HandSighting | null, atMs: number): Pose | null {
  if (!hand) return null;
  const pose = phase === 'grabbing' ? (hand.areThumbAndIndexApart ? 'palm' : 'pinch') : hand.pose;
  if (pose !== 'palm') return pose;
  if (phase === 'idle') return hand.isRaised ? pose : null;
  return gripPoseOf({ phase }) !== null && isLowering(recentPath, hand, atMs) ? null : pose;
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

function placeOf({ x, y }: HandSighting, atMs: number): TrackedPoint {
  return { x, y, atMs };
}

function withPlace(state: GestureState, hand: HandSighting | null, atMs: number): Pick<GestureState, 'recentPlaces' | 'recentPath'> {
  const isRecent = (place: TrackedPoint) => atMs - place.atMs <= FLICK_WINDOW_MS;
  const freshPlaces = state.recentPlaces.filter(isRecent);
  const recentPlaces = hand ? withLatestPlace(freshPlaces, placeOf(hand, atMs)) : freshPlaces;
  const steadyPlace = hand ? steadyPlaceOf(recentPlaces) : null;
  const freshPath = state.recentPath.filter(isRecent);
  return { recentPlaces, recentPath: steadyPlace ? [...freshPath, steadyPlace] : freshPath };
}

function withReading(state: GestureState, { hand, atMs }: HandReading): GestureState {
  return {
    ...withHeldPose(state, countedPoseOf(state, hand, atMs), atMs),
    lastFrameAtMs: atMs,
    handLastSeenMs: hand ? atMs : state.handLastSeenMs,
    ...withPlace(state, hand, atMs),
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

function moveHeldList(state: GestureState, { reading: { hand, atMs }, room }: FrameEvent, isSamePoseAsLastFrame: boolean): GestureStep {
  if (!state.grip || !hand) return unchanged(state);
  if (state.shownPose === 'palm') return unchanged({ ...state, grip: noteOpening(state.grip, atMs) });
  if (state.shownPose !== gripPoseOf(state)) return unchanged(state);
  const { grip, step } = keepHolding(state.grip, steadyPlaceOf(state.recentPlaces), room, isSamePoseAsLastFrame);
  return { state: { ...state, grip }, effects: step === 0 ? [] : [{ kind: 'aim', step }] };
}

function settledAimOf({ grip }: GestureState): readonly GestureEffect[] {
  const step = grip ? stepBackToSettledRow(grip) : 0;
  return step === 0 ? [] : [{ kind: 'settle-aim', step }];
}

function readyOutcomeOf(state: GestureState, hasParkedWords: boolean): PoseOutcome | undefined {
  if (state.hasActedOnHold || state.shownPose !== state.heldPose) return undefined;
  const outcome = outcomeOfHeldPose(state, hasParkedWords);
  return outcome && state.heldForMs >= outcome.holdMs ? outcome : undefined;
}

function promptIdOf(prompt: WaitingPrompt | null): string | null {
  return prompt === null || prompt === 'by-hand' ? prompt : prompt.promptId;
}

function withWaitingPrompt(state: GestureState, waitingPrompt: WaitingPrompt | null): GestureState {
  if (promptIdOf(state.waitingPrompt) === promptIdOf(waitingPrompt)) return state;
  return { ...state, waitingPrompt, hasActedOnHold: state.hasActedOnHold || (state.phase === 'engaged' && state.heldPose !== null) };
}

function advanceFrame(state: GestureState, frame: FrameEvent): GestureStep {
  const { reading, isBlocked, hasParkedWords } = frame;
  if (state.phase === 'off' || state.phase === 'starting' || state.phase === 'failed') return unchanged(state);
  const seen = withWaitingPrompt(withReading(state, reading), frame.waitingPrompt);
  if (seen.phase !== 'idle' && seen.phase !== 'dictating' && isHandLost(seen)) return letGoInto(seen, 'idle');
  if (isBlocked) {
    const spent = { ...seen, hasActedOnHold: seen.heldPose !== null };
    return gripPoseOf(spent) !== null ? letGoInto(spent, 'engaged') : unchanged(spent);
  }
  if (seen.phase === 'carrying' && isFlicking(seen)) return letGoInto({ ...seen, hasActedOnHold: true }, 'idle');
  const outcome = readyOutcomeOf(seen, hasParkedWords);
  if (!outcome) return moveHeldList(seen, frame, state.shownPose === seen.shownPose);
  const grip = gripPoseOf(outcome) !== null && reading.hand ? gripFrom(reading.hand, steadyPlaceOf(seen.recentPlaces) ?? placeOf(reading.hand, reading.atMs)) : null;
  return { state: { ...seen, phase: outcome.phase, hasActedOnHold: true, grip, recentPath: [] }, effects: [...settledAimOf(seen), ...outcome.effects] };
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
