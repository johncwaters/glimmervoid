import type { ResolvedDashboardShortcut } from '../shortcuts-core.ts';
import type { TerminalPromptAnswer } from '#shared/contracts/terminal-prompt.ts';
import { holdWheel, isVoiceChoice, leanWheel, openOverWheel, questionOf, wheelAround } from './answer-wheel-core.ts';
import type { WheelAim } from './answer-wheel-core.ts';
import type { CameraReading, HandReading, HandSighting, Pose, WaitingPrompt } from './gesture-types.ts';
import { gripFrom, keepHolding, noteOpening, steadyPlaceOf, stepBackToSettledRow, withLatestPlace } from './grip-core.ts';
import type { Grip, ListRoom, TrackedPoint } from './grip-core.ts';

const POSE_SETTLE_MS = 80;
const TRACKING_GAP_MS = 300;
const HAND_LOST_GRACE_MS = 1000;
const ATTENTIVE_FRAMES_PER_SECOND = 20;
const RESTING_FRAMES_PER_SECOND = 10;
const LOWERING_PALM_WIDTHS_PER_SECOND = 3;
const LOWERING_WINDOW_MS = 150;
const RECENT_PATH_MS = 300;
const THUMB_HOLD_MS = 800;
const PINCH_HOLD_MS = 250;

type GesturePhase = 'off' | 'starting' | 'idle' | 'engaged' | 'grabbing' | 'answering' | 'dictating' | 'failed';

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
  wheel: WheelAim | null;
  recentPlaces: readonly TrackedPoint[];
  recentPath: readonly TrackedPoint[];
  handPlace: TrackedPoint | null;
  otherHandPlace: TrackedPoint | null;
}

export type GestureEvent =
  | { kind: 'frame'; reading: HandReading; isBlocked: boolean; room: ListRoom; waitingPrompt: WaitingPrompt | null }
  | { kind: 'switched-on' | 'ready' | 'trouble' | 'dictation-ended' | 'tab-hidden' | 'switched-off' };

export type GestureEffect =
  | { kind: 'shortcut'; shortcut: ResolvedDashboardShortcut }
  | { kind: 'aim' | 'settle-aim'; step: number }
  | { kind: 'answer-prompt'; promptId: string; answer: TerminalPromptAnswer }
  | { kind: 'ask-by-hand' | 'start-aiming' | 'cancel-aim' | 'open-aimed' | 'start-dictation' | 'send-dictation' | 'finish-dictation' | 'discard-words' };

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
    palm: { holdMs: 300, phase: 'engaged', effects: [] },
  },
  engaged: {
    'point-right': { holdMs: 500, phase: 'engaged', effects: [{ kind: 'shortcut', shortcut: { action: 'next-attention', step: 0 } }] },
    phone: { holdMs: 500, phase: 'dictating', effects: [{ kind: 'start-dictation' }] },
    pinch: { holdMs: PINCH_HOLD_MS, phase: 'grabbing', effects: [{ kind: 'start-aiming' }] },
  },
  grabbing: {
    palm: { holdMs: 0, phase: 'engaged', effects: [{ kind: 'open-aimed' }] },
  },
  dictating: {
    phone: { holdMs: 500, phase: 'dictating', effects: [{ kind: 'send-dictation' }] },
  },
};

const GRIP_POSE_BY_PHASE: Partial<Record<GesturePhase, Pose>> = { grabbing: 'pinch', answering: 'pinch' };

const ANSWER_BY_THUMB: Partial<Record<Pose, TerminalPromptAnswer>> = { 'thumb-up': { kind: 'approve' }, 'thumb-down': { kind: 'deny' } };

const EFFECTS_OF_LETTING_GO: Partial<Record<GesturePhase, readonly GestureEffect[]>> = {
  grabbing: [{ kind: 'cancel-aim' }],
  dictating: [{ kind: 'finish-dictation' }],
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
  wheel: null,
  recentPlaces: [],
  recentPath: [],
  handPlace: null,
  otherHandPlace: null,
};

function idleCandidatesOf(hands: readonly HandSighting[]): readonly HandSighting[] {
  const raisedHands = hands.filter((hand) => hand.isRaised);
  const raisedPalms = raisedHands.filter((hand) => hand.pose === 'palm');
  return [raisedPalms, raisedHands].find((group) => group.length > 0) ?? hands;
}

function freshPlace(place: TrackedPoint | null, atMs: number): TrackedPoint | null {
  return place && atMs - place.atMs <= HAND_LOST_GRACE_MS ? place : null;
}

function distanceBetween({ x, y }: HandSighting, place: TrackedPoint | null): number {
  return place ? Math.hypot(x - place.x, y - place.y) : 0;
}

export function readingInUse(state: GestureState, { hands, ...frame }: CameraReading): HandReading {
  const handPlace = freshPlace(state.handPlace, frame.atMs);
  const otherHandPlace = handPlace && freshPlace(state.otherHandPlace, frame.atMs);
  const isOtherHand = (hand: HandSighting) => otherHandPlace !== null && distanceBetween(hand, otherHandPlace) < distanceBetween(hand, handPlace);
  const candidates = state.phase === 'idle' ? idleCandidatesOf(hands) : hands.filter((hand) => !isOtherHand(hand));
  const hand = [...candidates].sort((first, second) => distanceBetween(first, handPlace) - distanceBetween(second, handPlace))[0] ?? null;
  const isSameHand = (sighting: HandSighting) => hand !== null && Math.hypot(sighting.x - hand.x, sighting.y - hand.y) <= hand.handUnit;
  return { ...frame, hand, otherHands: hands.filter((sighting) => !isSameHand(sighting)) };
}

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
  if (waitingPrompt === null || questionOf(waitingPrompt)) return undefined;
  const isPermission = waitingPrompt !== 'by-hand' && waitingPrompt.kind === 'permission';
  return { holdMs: THUMB_HOLD_MS, phase: 'engaged', effects: [isPermission ? { kind: 'answer-prompt', promptId: waitingPrompt.promptId, answer: thumbAnswer } : { kind: 'ask-by-hand' }] };
}

function letGoOfAnswerOutcomeOf({ wheel, waitingPrompt }: Pick<GestureState, 'wheel' | 'waitingPrompt'>): PoseOutcome {
  const question = questionOf(waitingPrompt);
  const heldIndex = wheel?.heldIndex ?? null;
  if (!question || heldIndex === null || wheel?.leanedIndex !== heldIndex) return { holdMs: 0, phase: 'engaged', effects: [] };
  if (isVoiceChoice(question, heldIndex)) return { holdMs: 0, phase: 'dictating', effects: [{ kind: 'start-dictation' }] };
  return { holdMs: 0, phase: 'engaged', effects: [{ kind: 'answer-prompt', promptId: question.promptId, answer: { kind: 'option', optionIndex: heldIndex, label: question.options[heldIndex] } }] };
}

export function outcomeOfHeldPose(state: Pick<GestureState, 'phase' | 'heldPose' | 'waitingPrompt' | 'wheel'>): PoseOutcome | undefined {
  const { phase, heldPose, waitingPrompt, wheel } = state;
  if (heldPose === null) return undefined;
  if (phase === 'answering') return heldPose === 'palm' ? letGoOfAnswerOutcomeOf(state) : undefined;
  if (phase === 'engaged' && heldPose === 'pinch' && questionOf(waitingPrompt)) {
    return (wheel?.leanedIndex ?? null) === null ? undefined : { holdMs: PINCH_HOLD_MS, phase: 'answering', effects: [] };
  }
  const thumbAnswer = ANSWER_BY_THUMB[heldPose];
  if (phase === 'engaged' && thumbAnswer) return thumbOutcomeOf(thumbAnswer, waitingPrompt);
  return POSE_OUTCOMES_BY_PHASE[phase]?.[heldPose];
}

function unchanged(state: GestureState): GestureStep {
  return { state, effects: [] };
}

function letGoInto(state: GestureState, phase: GesturePhase): GestureStep {
  return { state: { ...state, phase, grip: null, wheel: null, recentPath: [] }, effects: EFFECTS_OF_LETTING_GO[state.phase] ?? [] };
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
  const pose = GRIP_POSE_BY_PHASE[phase] === 'pinch' ? (hand.areThumbAndIndexApart ? 'palm' : 'pinch') : hand.pose;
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
  const isRecent = (place: TrackedPoint) => atMs - place.atMs <= RECENT_PATH_MS;
  const freshPlaces = state.recentPlaces.filter(isRecent);
  const recentPlaces = hand ? withLatestPlace(freshPlaces, placeOf(hand, atMs)) : freshPlaces;
  const steadyPlace = hand ? steadyPlaceOf(recentPlaces) : null;
  const freshPath = state.recentPath.filter(isRecent);
  return { recentPlaces, recentPath: steadyPlace ? [...freshPath, steadyPlace] : freshPath };
}

function withReading(state: GestureState, { hand, otherHands, atMs }: HandReading): GestureState {
  const [otherHand] = otherHands;
  return {
    ...withHeldPose(state, countedPoseOf(state, hand, atMs), atMs),
    lastFrameAtMs: atMs,
    handLastSeenMs: hand ? atMs : state.handLastSeenMs,
    handPlace: hand ? placeOf(hand, atMs) : state.handPlace,
    otherHandPlace: otherHand ? placeOf(otherHand, atMs) : state.otherHandPlace,
    ...withPlace(state, hand, atMs),
  };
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

function readyOutcomeOf(state: GestureState): PoseOutcome | undefined {
  if (state.hasActedOnHold || state.shownPose !== state.heldPose) return undefined;
  const outcome = outcomeOfHeldPose(state);
  return outcome && state.heldForMs >= outcome.holdMs ? outcome : undefined;
}

function promptIdOf(prompt: WaitingPrompt | null): string | null {
  return prompt === null || prompt === 'by-hand' ? prompt : prompt.promptId;
}

function withWaitingPrompt(state: GestureState, waitingPrompt: WaitingPrompt | null): GestureState {
  if (promptIdOf(state.waitingPrompt) === promptIdOf(waitingPrompt)) return state;
  return { ...state, phase: state.phase === 'answering' ? 'engaged' : state.phase, waitingPrompt, wheel: null, hasActedOnHold: state.hasActedOnHold || ((state.phase === 'engaged' || state.phase === 'answering') && state.heldPose !== null) };
}

function withWheel(state: GestureState, { hand, atMs }: HandReading): GestureState {
  const question = questionOf(state.waitingPrompt);
  if (!question || (state.phase !== 'engaged' && state.phase !== 'answering')) return state.wheel ? { ...state, wheel: null } : state;
  if (!hand) return state;
  const place = steadyPlaceOf(state.recentPlaces) ?? placeOf(hand, atMs);
  if (!state.wheel) return { ...state, wheel: wheelAround(place) };
  if (state.phase === 'answering' && state.shownPose === 'palm') return { ...state, wheel: openOverWheel(state.wheel, question, hand, place) };
  const leaningPose = state.phase === 'answering' ? 'pinch' : 'palm';
  return state.shownPose === leaningPose ? { ...state, wheel: leanWheel(state.wheel, question, hand, place) } : state;
}

function advanceFrame(state: GestureState, frame: FrameEvent): GestureStep {
  const { reading, isBlocked } = frame;
  if (state.phase === 'off' || state.phase === 'starting' || state.phase === 'failed') return unchanged(state);
  const seen = withWheel(withWaitingPrompt(withReading(state, reading), frame.waitingPrompt), reading);
  if (seen.phase !== 'idle' && seen.phase !== 'dictating' && isHandLost(seen)) return letGoInto(seen, 'idle');
  if (isBlocked) {
    const spent = { ...seen, hasActedOnHold: seen.heldPose !== null };
    return gripPoseOf(spent) !== null ? letGoInto(spent, 'engaged') : unchanged(spent);
  }
  const outcome = readyOutcomeOf(seen);
  if (!outcome) return moveHeldList(seen, frame, state.shownPose === seen.shownPose);
  const place = reading.hand && (steadyPlaceOf(seen.recentPlaces) ?? placeOf(reading.hand, reading.atMs));
  const isTakingAnswer = outcome.phase === 'answering';
  const grip = gripPoseOf(outcome) !== null && !isTakingAnswer && reading.hand && place ? gripFrom(reading.hand, place) : null;
  const wheel = isTakingAnswer && seen.wheel && reading.hand && place ? holdWheel(seen.wheel, reading.hand, place) : null;
  return { state: { ...seen, phase: outcome.phase, hasActedOnHold: true, grip, wheel, recentPath: [] }, effects: [...settledAimOf(seen), ...outcome.effects] };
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
    case 'trouble':
      return state.phase === 'off' ? unchanged(state) : stopWith(state, 'failed');
    case 'tab-hidden':
      return stopWith(state, 'off');
    case 'switched-off':
      return { state: GESTURES_OFF, effects: [...stopWith(state, 'off').effects, { kind: 'discard-words' }] };
  }
}
