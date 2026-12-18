import type { ResolvedDashboardShortcut } from '../shortcuts-core.ts';
import type { TerminalPromptAnswer } from '#shared/contracts/terminal-prompt.ts';
import { isVoiceChoice, leanWheel, openOverWheel, questionOf, UNTOUCHED_WHEEL, wheelAround } from './answer-wheel-core.ts';
import type { WheelAim } from './answer-wheel-core.ts';
import type { CameraReading, HandReading, HandSighting, PicturePoint, Pose, WaitingPrompt } from './gesture-types.ts';
import { FLICK_TRAIL_MS, flickOf, isPalmStill, palmSpeedOf } from './flick-core.ts';
import type { FlickDirection, SizedPoint } from './flick-core.ts';
import { gripFrom, keepHolding, noteOpening, steadyPlaceOf, stepBackToSettledRow, withLatestPlace } from './grip-core.ts';
import type { Grip, ListRoom, TrackedPoint } from './grip-core.ts';

const POSE_SETTLE_MS = 45;
const TRACKING_GAP_MS = 300;
const HAND_LOST_GRACE_MS = 1000;
const PALM_START_MS = 120;
const ATTENTIVE_FRAMES_PER_SECOND = 30;
const RESTING_FRAMES_PER_SECOND = 15;
const LOWERING_PALM_WIDTHS_PER_SECOND = 3;
const LOWERING_WINDOW_MS = 150;
const RECENT_PATH_MS = 300;
const WAVE_RETURN_MS = 800;
const WAVE_TILT_RADIANS = Math.PI / 6;
const WAVE_UPRIGHT_RADIANS = Math.PI / 12;
const FIST_HOLD_MS = 300;
const PINCH_HOLD_MS = 250;
const HOLD_STILL_PALM_WIDTHS_PER_SECOND = 1.5;
const AFTER_FLICK_LOCKOUT_MS = 600;
const AFTER_GRIP_LOCKOUT_MS = 500;

type GesturePhase = 'off' | 'starting' | 'idle' | 'engaged' | 'grabbing' | 'answering' | 'dictating' | 'failed';

type WaveDirection = 'wave-right' | 'wave-left';
type Wave = TrackedPoint & {
  handedness?: string;
  direction: WaveDirection | null;
  isConfirmed: boolean;
};

interface HandTrack extends TrackedPoint {
  handedness?: string;
  pose: Pose | null;
  previous: TrackedPoint | null;
}

export interface GestureState {
  phase: GesturePhase;
  heldPose: Pose | null;
  heldForMs: number;
  hasActedOnHold: boolean;
  dictationPalm: HandTrack | null;
  lastFlickAtMs: number;
  gripEndedAtMs: number;
  flickTrail: readonly SizedPoint[];
  wave: Wave | 'spent' | null;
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
  handPlace: HandTrack | null;
  otherHandPlace: HandTrack | null;
}

type SelectedReading = HandReading & { hasSwitchedHands: boolean };

export type GestureEvent =
  | { kind: 'frame'; reading: SelectedReading; isBlocked: boolean; room: ListRoom; waitingPrompt: WaitingPrompt | null }
  | { kind: 'switched-on' | 'ready' | 'trouble' | 'dictation-ended' | 'tab-hidden' | 'switched-off' };

export type GestureEffect =
  | { kind: 'shortcut'; shortcut: ResolvedDashboardShortcut }
  | { kind: 'aim' | 'settle-aim'; step: number }
  | { kind: 'answer-prompt'; promptId: string; answer: TerminalPromptAnswer }
  | { kind: 'ask-by-hand' | 'start-aiming' | 'cancel-aim' | 'open-aimed' | 'start-dictation' | 'send-dictation' | 'scrap-dictation' | 'finish-dictation' | 'discard-words' };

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
    palm: { holdMs: PALM_START_MS, phase: 'engaged', effects: [] },
  },
  engaged: {
    fist: { holdMs: FIST_HOLD_MS, phase: 'dictating', effects: [{ kind: 'start-dictation' }] },
    pinch: { holdMs: PINCH_HOLD_MS, phase: 'grabbing', effects: [{ kind: 'start-aiming' }] },
  },
  grabbing: {
    palm: { holdMs: 0, phase: 'engaged', effects: [{ kind: 'open-aimed' }] },
  },
};

const SHORTCUT_BY_FLICK: Readonly<Record<FlickDirection, ResolvedDashboardShortcut>> = {
  right: { action: 'next-attention', step: 0 },
  up: { action: 'quick-session', step: 0 },
  left: { action: 'close-session', step: 0 },
};

const GRIP_POSE_BY_PHASE: Partial<Record<GesturePhase, Pose>> = { grabbing: 'pinch', answering: 'pinch' };

const EFFECTS_OF_LETTING_GO: Partial<Record<GesturePhase, readonly GestureEffect[]>> = {
  grabbing: [{ kind: 'cancel-aim' }],
  dictating: [{ kind: 'finish-dictation' }],
};

export const GESTURES_OFF: GestureState = {
  phase: 'off',
  heldPose: null,
  heldForMs: 0,
  hasActedOnHold: false,
  dictationPalm: null,
  lastFlickAtMs: -Infinity,
  gripEndedAtMs: -Infinity,
  flickTrail: [],
  wave: null,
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

function trackHand(track: HandTrack | null, hand: HandSighting, atMs: number): HandTrack {
  const previous = track && atMs - track.atMs < TRACKING_GAP_MS ? placeOf(track, track.atMs) : null;
  return { ...placeOf(hand, atMs), pose: hand.pose, handedness: hand.handedness ?? (previous ? track?.handedness : undefined), previous };
}

function predictedPlace(track: HandTrack, atMs: number): TrackedPoint {
  const { previous, x, y } = track;
  const elapsedMs = atMs - track.atMs;
  if (!previous || elapsedMs >= TRACKING_GAP_MS || track.atMs <= previous.atMs) return track;
  const framesAhead = Math.min(1, elapsedMs / (track.atMs - previous.atMs));
  return { x: x + (x - previous.x) * framesAhead, y: y + (y - previous.y) * framesAhead, atMs };
}

function distanceSquared(hand: PicturePoint, place: TrackedPoint): number {
  return (hand.x - place.x) ** 2 + (hand.y - place.y) ** 2;
}

function areOppositeHands(first: Pick<HandSighting, 'handedness'>, second: Pick<HandSighting, 'handedness'>): boolean {
  return !!first.handedness && !!second.handedness && first.handedness !== second.handedness;
}

function controllingHand(state: GestureState, hands: readonly HandSighting[], atMs: number): HandSighting | null {
  const { handPlace, otherHandPlace, phase } = state;
  const isChoosingHand = phase === 'idle' && (!state.wheel || !handPlace || atMs - handPlace.atMs > HAND_LOST_GRACE_MS);
  const [first, second] = isChoosingHand ? idleCandidatesOf(hands) : hands;
  if (!first || !handPlace || atMs - handPlace.atMs > HAND_LOST_GRACE_MS) return first ?? null;
  if (isChoosingHand || !otherHandPlace || atMs - otherHandPlace.atMs > HAND_LOST_GRACE_MS) {
    return second && distanceSquared(second, handPlace) < distanceSquared(first, handPlace) ? second : first;
  }
  function assignmentCost(active: TrackedPoint, other: TrackedPoint): number {
    return distanceSquared(first, active) + (second ? distanceSquared(second, other) : 0);
  }
  const active = predictedPlace(handPlace, atMs);
  const other = predictedPlace(otherHandPlace, atMs);
  const isFirstPredicted = assignmentCost(active, other) <= assignmentCost(other, active);
  const isFirstNearest = assignmentCost(handPlace, otherHandPlace) <= assignmentCost(otherHandPlace, handPlace);
  const isClose = distanceSquared(handPlace, otherHandPlace) <= (2 * first.palmWidth) ** 2;
  if ((isClose || isFirstPredicted !== isFirstNearest) && areOppositeHands(handPlace, otherHandPlace)) {
    if (first.handedness !== second?.handedness) {
      if (first.handedness === handPlace.handedness || second?.handedness === otherHandPlace.handedness) return first;
      return second ?? null;
    }
  }
  if (isFirstPredicted === isFirstNearest) return isFirstPredicted ? first : second ?? null;
  if (handPlace.pose !== otherHandPlace.pose && first.pose !== second?.pose) {
    if (first.pose === handPlace.pose && first.pose !== null) return first;
    if (first.pose === otherHandPlace.pose && first.pose !== null) return second ?? null;
    if (second && second.pose === handPlace.pose && second.pose !== null) return second;
  }
  if (second && first.pose === second.pose && handPlace.pose === otherHandPlace.pose) {
    const nearestCost = isFirstNearest ? assignmentCost(handPlace, otherHandPlace) : assignmentCost(otherHandPlace, handPlace);
    if (nearestCost > (first.palmWidth / 4) ** 2) return isFirstPredicted ? first : second;
  }
  return isFirstNearest ? first : second ?? null;
}

export function readingInUse(state: GestureState, { hands: sightings, ...frame }: CameraReading): SelectedReading {
  const tracked = controllingHand(state, sightings, frame.atMs);
  const [raised, secondRaised] = sightings.filter((sighting) => sighting.isRaised);
  const lowered = raised && !secondRaised ? sightings.find((hand) => !hand.isRaised) : null;
  const hand = lowered ? raised : tracked;
  const previous = state.handPlace;
  const isNewNeighbor = state.otherHandPlace?.atMs !== state.lastFrameAtMs;
  const couldBePrevious = lowered && previous && !areOppositeHands(previous, lowered) && (
    (previous.handedness && previous.handedness === lowered.handedness) ||
    (isNewNeighbor && distanceSquared(lowered, previous) <= (2 * lowered.palmWidth) ** 2)
  );
  const hasSwitchedHands = !!hand && !!previous && (hand !== tracked || areOppositeHands(previous, hand) || (!hand.handedness && !!couldBePrevious));
  const isSameHand = (sighting: HandSighting) => hand !== null && sighting.isRaised === hand.isRaised && !areOppositeHands(hand, sighting) && Math.hypot(sighting.x - hand.x, sighting.y - hand.y) <= hand.handUnit;
  return { ...frame, hand, hasSwitchedHands, otherHands: sightings.filter((sighting) => !isSameHand(sighting)) };
}

export function isCameraWanted({ phase }: GestureState): boolean {
  return phase !== 'off' && phase !== 'failed';
}

function isHandLost({ lastFrameAtMs, handLastSeenMs }: GestureState): boolean {
  return handLastSeenMs === -Infinity || lastFrameAtMs - handLastSeenMs >= HAND_LOST_GRACE_MS;
}

export function framesPerSecondFor(state: GestureState): number {
  return state.phase !== 'idle' || !isHandLost(state) ? ATTENTIVE_FRAMES_PER_SECOND : RESTING_FRAMES_PER_SECOND;
}

export function gripPoseOf({ phase }: Pick<GestureState, 'phase'>): Pose | null {
  return GRIP_POSE_BY_PHASE[phase] ?? null;
}

function letGoOfAnswerOutcomeOf({ wheel, waitingPrompt }: Pick<GestureState, 'wheel' | 'waitingPrompt'>): PoseOutcome {
  const question = questionOf(waitingPrompt);
  const heldIndex = wheel?.heldIndex ?? null;
  if (!question || heldIndex === null || wheel?.leanedIndex !== heldIndex) return { holdMs: 0, phase: 'engaged', effects: [] };
  if (isVoiceChoice(question, heldIndex)) return { holdMs: 0, phase: 'dictating', effects: [{ kind: 'start-dictation' }] };
  return { holdMs: 0, phase: 'engaged', effects: [{ kind: 'answer-prompt', promptId: question.promptId, answer: { kind: 'option', optionIndex: heldIndex, label: question.options[heldIndex] } }] };
}

export function outcomeOfHeldPose(state: Pick<GestureState, 'phase' | 'heldPose' | 'waitingPrompt' | 'wheel' | 'dictationPalm'>): PoseOutcome | undefined {
  const { phase, heldPose, waitingPrompt, wheel } = state;
  if (heldPose === null) return undefined;
  if (heldPose === 'fist' && !state.dictationPalm) return undefined;
  if (phase === 'answering') return heldPose === 'palm' ? letGoOfAnswerOutcomeOf(state) : undefined;
  if (phase === 'engaged' && heldPose === 'pinch' && questionOf(waitingPrompt)) {
    return (wheel?.leanedIndex ?? null) === null ? undefined : { holdMs: 0, phase: 'answering', effects: [] };
  }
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
  return gripPoseOf({ phase }) !== null && isLowering(recentPath, hand, atMs) ? null : pose;
}

function withHeldPose(state: GestureState, shownPose: Pose | null, atMs: number, isHandStill: boolean): GestureState {
  const sinceLastFrameMs = atMs - state.lastFrameAtMs;
  const isUnbroken = shownPose === state.shownPose && sinceLastFrameMs < TRACKING_GAP_MS;
  const isContinuingHold = (state.phase !== 'idle' && state.hasActedOnHold) || atMs - state.heldPoseLastShownMs < TRACKING_GAP_MS;
  if (shownPose !== null && shownPose === state.heldPose && isContinuingHold) {
    const heldForMs = isUnbroken && isHandStill ? state.heldForMs + sinceLastFrameMs : shownPose === 'palm' ? 0 : state.heldForMs;
    return { ...state, shownPose, candidateSinceMs: null, heldPoseLastShownMs: atMs, heldForMs };
  }
  const sinceMs = isUnbroken ? state.candidateSinceMs ?? atMs : atMs;
  if (shownPose !== null && atMs - sinceMs >= POSE_SETTLE_MS) {
    return { ...state, shownPose, candidateSinceMs: null, heldPose: shownPose, heldPoseLastShownMs: atMs, heldForMs: atMs - sinceMs, hasActedOnHold: false };
  }
  const seen = { ...state, shownPose, candidateSinceMs: shownPose === null ? null : sinceMs };
  if (state.heldPose === null || atMs - state.heldPoseLastShownMs < TRACKING_GAP_MS) return seen;
  return { ...seen, heldPose: null, heldForMs: 0, hasActedOnHold: false };
}

function placeOf({ x, y }: PicturePoint, atMs: number): TrackedPoint {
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

function withFlickTrail({ flickTrail, lastFrameAtMs, handLastSeenMs }: GestureState, hand: HandSighting | null, atMs: number): readonly SizedPoint[] {
  const isTrackingUnbroken = atMs - lastFrameAtMs < TRACKING_GAP_MS;
  const recentTrail = isTrackingUnbroken ? flickTrail.filter((point) => atMs - point.atMs <= FLICK_TRAIL_MS) : [];
  if (!hand) return recentTrail;
  const wasLostWhileStill = handLastSeenMs !== lastFrameAtMs && palmSpeedOf(recentTrail) < HOLD_STILL_PALM_WIDTHS_PER_SECOND;
  return [...recentTrail, { x: hand.x, y: hand.y, atMs, palmWidth: hand.palmWidth, wasLostWhileStill }];
}

function dictationPalmOf(state: GestureState, hand: HandSighting | null, atMs: number): HandTrack | null {
  const palm = state.dictationPalm;
  if (!palm || !hand || state.waitingPrompt || atMs - state.lastFrameAtMs >= TRACKING_GAP_MS) return null;
  if (areOppositeHands(palm, hand) || distanceSquared(hand, palm) > hand.palmWidth ** 2) return null;
  if (hand.pose !== null && hand.pose !== 'fist') return null;
  return atMs - palm.atMs < HAND_LOST_GRACE_MS ? palm : null;
}

function withReading(state: GestureState, { hand, otherHands, atMs }: HandReading): GestureState {
  const [otherHand] = otherHands;
  const flickTrail = withFlickTrail(state, hand, atMs);
  const isStill = isPalmStill(flickTrail);
  const isStarting = state.phase === 'idle';
  const isUpright = hand?.pose === 'palm' && Math.abs(hand.wristTiltRadians) <= Math.PI / 4;
  const needsUprightPalm = isStarting || (state.phase === 'engaged' && !state.waitingPrompt && hand?.pose === 'palm');
  const pose = (needsUprightPalm && !isUpright) || (isStarting && !isStill) ? null : countedPoseOf(state, hand, atMs);
  const seen = withHeldPose(state, pose, atMs, isStill);
  const handPlace = hand ? trackHand(state.handPlace, hand, atMs) : state.handPlace;
  const canDictate = (isStarting || state.phase === 'engaged') && !state.waitingPrompt && isUpright && isStill && seen.heldPose === 'palm' && seen.heldForMs >= PALM_START_MS;
  return {
    ...seen,
    dictationPalm: canDictate ? handPlace : dictationPalmOf(state, hand, atMs),
    flickTrail,
    lastFrameAtMs: atMs,
    handLastSeenMs: hand ? atMs : state.handLastSeenMs,
    handPlace,
    otherHandPlace: otherHand ? trackHand(state.otherHandPlace, otherHand, atMs) : state.otherHandPlace,
    ...withPlace(state, hand, atMs),
  };
}

function moveHeldList(state: GestureState, { reading: { hand, atMs }, room }: FrameEvent, isSamePoseAsLastFrame: boolean): GestureStep {
  if (!state.grip || !hand) return unchanged(state);
  if (state.shownPose === 'palm') return unchanged({ ...state, grip: noteOpening(state.grip, atMs) });
  if (state.shownPose !== gripPoseOf(state)) return unchanged(state);
  const { grip, step } = keepHolding(state.grip, state.recentPlaces, room, isSamePoseAsLastFrame);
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

function snapshotPrompt(prompt: WaitingPrompt | null): WaitingPrompt | null {
  if (!prompt || prompt === 'by-hand') return prompt;
  return prompt.kind === 'question' ? { ...prompt, options: [...prompt.options] } : { ...prompt };
}

function withWaitingPrompt(state: GestureState, waitingPrompt: WaitingPrompt | null): GestureState {
  if (promptIdOf(state.waitingPrompt) === promptIdOf(waitingPrompt)) return state;
  const wave = state.phase === 'dictating' ? state.wave : null;
  return { ...state, phase: state.phase === 'answering' ? 'engaged' : state.phase, waitingPrompt: snapshotPrompt(waitingPrompt), wave, dictationPalm: null, wheel: null, hasActedOnHold: state.hasActedOnHold || ((state.phase === 'engaged' || state.phase === 'answering') && state.heldPose !== null) };
}

function withWheel(state: GestureState, { hand, atMs }: HandReading): GestureState {
  if (state.phase === 'idle') return state;
  const question = questionOf(state.waitingPrompt);
  if (!question || (state.phase !== 'engaged' && state.phase !== 'answering')) return state.wheel ? { ...state, wheel: null } : state;
  if (!hand) return state;
  const place = steadyPlaceOf(state.recentPlaces) ?? placeOf(hand, atMs);
  if (!state.wheel) return { ...state, wheel: wheelAround(place) };
  if (state.phase === 'engaged' && state.heldPose === 'pinch' && state.wheel.leanedIndex === null) return { ...state, hasActedOnHold: true };
  if (state.phase === 'answering' && state.shownPose === 'palm') return { ...state, wheel: openOverWheel(state.wheel, question, hand, place) };
  const leaningPose = state.phase === 'answering' ? 'pinch' : 'palm';
  return state.shownPose === leaningPose ? { ...state, wheel: leanWheel(state.wheel, question, hand, place) } : state;
}

function canFlick(state: GestureState, atMs: number): boolean {
  if (state.phase !== 'engaged' || state.heldPose !== 'palm' || questionOf(state.waitingPrompt)) return false;
  return atMs - state.lastFlickAtMs >= AFTER_FLICK_LOCKOUT_MS && atMs - state.gripEndedAtMs >= AFTER_GRIP_LOCKOUT_MS;
}

function finishWave(state: GestureState, direction: WaveDirection): GestureStep {
  const isRight = direction === 'wave-right';
  const next = { ...state, wave: 'spent' as const, flickTrail: [] };
  if (state.phase === 'dictating') {
    if (isRight) return { state: next, effects: [{ kind: 'send-dictation' }] };
    return { state: { ...GESTURES_OFF, phase: 'idle' }, effects: [{ kind: 'scrap-dictation' }] };
  }
  const prompt = state.waitingPrompt;
  if (!prompt || prompt === 'by-hand' || prompt.kind !== 'permission') return { state: next, effects: [{ kind: 'ask-by-hand' }] };
  return { state: next, effects: [{ kind: 'answer-prompt', promptId: prompt.promptId, answer: { kind: isRight ? 'approve' : 'deny' } }] };
}

function waveStepOf(state: GestureState, hand: HandSighting | null, previousFrameAtMs: number): GestureStep {
  const { phase, wave, waitingPrompt, lastFrameAtMs: atMs } = state;
  if (wave === 'spent') return unchanged(state);
  const canAnswer = phase === 'engaged' && waitingPrompt !== null && !questionOf(waitingPrompt);
  if (!canAnswer && phase !== 'dictating') return unchanged(state);
  const reset = () => unchanged(wave ? { ...state, wave: null } : state);
  if (hand?.pose !== 'palm' || !hand.isRaised || state.heldPose !== 'palm' || atMs - previousFrameAtMs >= TRACKING_GAP_MS) return reset();
  if (wave && (wave.handedness !== hand.handedness || distanceSquared(hand, wave) > hand.palmWidth ** 2 || atMs - wave.atMs > WAVE_RETURN_MS)) return reset();
  const tilt = hand.wristTiltRadians;
  if (Math.abs(tilt) <= WAVE_UPRIGHT_RADIANS) {
    if (wave?.isConfirmed && wave.direction) return finishWave(state, wave.direction);
    return unchanged({ ...state, wave: { ...placeOf(hand, atMs), handedness: hand.handedness, direction: null, isConfirmed: false } });
  }
  if (!wave || Math.abs(tilt) < WAVE_TILT_RADIANS) return unchanged(state);
  const direction = tilt > 0 ? 'wave-right' : 'wave-left';
  if (wave.direction && wave.direction !== direction) return reset();
  return unchanged({ ...state, wave: { ...wave, direction, isConfirmed: wave.direction === direction } });
}

function flickStepOf(state: GestureState, atMs: number): GestureStep | null {
  const direction = canFlick(state, atMs) ? flickOf(state.flickTrail) : null;
  if (direction === null) return null;
  return {
    state: { ...state, lastFlickAtMs: atMs, dictationPalm: null, flickTrail: [], wave: state.wave === 'spent' ? 'spent' : null, hasActedOnHold: true },
    effects: [{ kind: 'shortcut', shortcut: SHORTCUT_BY_FLICK[direction] }],
  };
}

function withGripEnd(before: GestureState, { state, effects }: GestureStep, atMs: number): GestureStep {
  if (gripPoseOf(before) === null || gripPoseOf(state) !== null) return { state, effects };
  return { state: { ...state, gripEndedAtMs: atMs }, effects };
}

function advanceFrame(state: GestureState, frame: FrameEvent): GestureStep {
  return withGripEnd(state, advanceFrameAt(state, frame), frame.reading.atMs);
}

function advanceFrameAt(state: GestureState, frame: FrameEvent): GestureStep {
  const { reading, isBlocked } = frame;
  if (state.phase === 'off' || state.phase === 'starting' || state.phase === 'failed') return unchanged(state);
  const isAiming = (state.phase === 'engaged' || state.phase === 'answering') && questionOf(frame.waitingPrompt) !== null;
  const hasGap = reading.atMs - state.handLastSeenMs >= TRACKING_GAP_MS;
  const hasLostAim = isAiming && (isBlocked || hasGap);
  const hasLoweredHand = reading.hand ? !reading.hand.isRaised : state.phase === 'engaged' && hasGap;
  if (hasLostAim || reading.hasSwitchedHands || hasLoweredHand) {
    const phase = state.phase === 'dictating' ? 'dictating' : 'idle';
    const wheel = isAiming || (state.wheel && questionOf(frame.waitingPrompt)) ? UNTOUCHED_WHEEL : null;
    const prompt = withWaitingPrompt(state, frame.waitingPrompt);
    const reset: GestureState = { ...GESTURES_OFF, phase, waitingPrompt: prompt.waitingPrompt, wheel, lastFrameAtMs: reading.atMs, wave: prompt.wave === 'spent' ? 'spent' : null };
    return { state: reset, effects: state.phase === 'grabbing' ? [{ kind: 'cancel-aim' }] : [] };
  }
  const seen = withWheel(withWaitingPrompt(withReading(state, reading), frame.waitingPrompt), reading);
  if (seen.phase !== 'idle' && seen.phase !== 'dictating' && isHandLost(seen)) return letGoInto(seen, 'idle');
  if (isBlocked) {
    const spent = { ...seen, wave: seen.wave === 'spent' ? seen.wave : null, dictationPalm: null, heldForMs: 0, hasActedOnHold: seen.heldPose !== null };
    return gripPoseOf(spent) !== null ? letGoInto(spent, 'engaged') : unchanged(spent);
  }
  const flicked = flickStepOf(seen, reading.atMs);
  if (flicked) return flicked;
  const outcome = readyOutcomeOf(seen);
  if (!outcome) {
    if (seen.phase === 'engaged' || seen.phase === 'dictating') return waveStepOf(seen, reading.hand, state.lastFrameAtMs);
    return moveHeldList(seen, frame, state.shownPose === seen.shownPose);
  }
  const place = reading.hand && (steadyPlaceOf(seen.recentPlaces) ?? placeOf(reading.hand, reading.atMs));
  const isTakingAnswer = outcome.phase === 'answering';
  const grip = gripPoseOf(outcome) !== null && !isTakingAnswer && reading.hand && place ? gripFrom(reading.hand, place) : null;
  const wheel = isTakingAnswer && seen.wheel ? { ...seen.wheel, heldIndex: seen.wheel.leanedIndex } : null;
  const next: GestureState = { ...seen, phase: outcome.phase, hasActedOnHold: true, grip, wheel, wave: seen.wave === 'spent' ? 'spent' : null, recentPath: [] };
  if (seen.phase === 'idle') return waveStepOf(next, reading.hand, state.lastFrameAtMs);
  return { state: { ...next, dictationPalm: null }, effects: [...settledAimOf(seen), ...outcome.effects] };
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
      return unchanged(state.phase === 'dictating' ? { ...GESTURES_OFF, phase: 'idle' } : state);
    case 'trouble':
      return state.phase === 'off' ? unchanged(state) : stopWith(state, 'failed');
    case 'tab-hidden':
      return stopWith(state, 'off');
    case 'switched-off':
      return { state: GESTURES_OFF, effects: [...stopWith(state, 'off').effects, { kind: 'discard-words' }] };
  }
}
