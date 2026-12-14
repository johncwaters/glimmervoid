import { outcomeOfHeldPose } from './gesture-core.ts';
import type { GestureState } from './gesture-core.ts';
import type { FingerBend, HandReading, HandSighting, PicturePoint, Pose } from './gesture-types.ts';

export interface CameraViewState {
  sign: string;
  step: string;
  points: readonly PicturePoint[];
  frameWidth: number;
  frameHeight: number;
  fingertipGap: number | null;
  fingerBends: readonly string[];
}

const SIGN_NAMES: Readonly<Record<Pose, string>> = {
  palm: 'Open palm',
  'point-right': 'Point right',
  pinch: 'Pinch',
  phone: 'Phone hand',
  fist: 'Fist',
  'thumb-up': 'Thumb up',
  'thumb-down': 'Thumb down',
};

const STEP_BY_PHASE: Readonly<Record<GestureState['phase'], string>> = {
  off: 'Off',
  starting: 'Starting',
  failed: 'Stopped',
  idle: 'Start with an open palm',
  engaged: 'Ready',
  grabbing: 'Moving the list',
  answering: 'Choosing an answer',
  dictating: 'Listening',
  carrying: 'Carrying words',
};

const BEND_NAMES: Readonly<Record<FingerBend, string>> = { straight: 'Straight', folded: 'Folded', unsure: 'Between' };
export const FINGER_NAMES = ['Index', 'Middle', 'Ring', 'Little'] as const;

function engagedStepOf(gesture: GestureState, hasParkedWords: boolean): string {
  if (gesture.heldPose === null || gesture.heldPose === 'palm') return STEP_BY_PHASE.engaged;
  if (gesture.hasActedOnHold) return 'Change sign to go on';
  return outcomeOfHeldPose(gesture, hasParkedWords) ? 'Keep holding' : 'Nothing to do with this sign';
}

function idlePalmStepOf(gesture: GestureState, hand: HandSighting): string {
  if (gesture.hasActedOnHold) return 'Lower your hand, then raise it';
  return hand.isRaised ? 'Keep your palm up' : 'Point your fingers up';
}

function stepOf(gesture: GestureState, { hand }: HandReading, isBlocked: boolean, hasParkedWords: boolean): string {
  if (isBlocked) return 'Paused by a dialog or typing';
  if (gesture.phase === 'idle' && hand?.pose === 'palm') return idlePalmStepOf(gesture, hand);
  return gesture.phase === 'engaged' ? engagedStepOf(gesture, hasParkedWords) : STEP_BY_PHASE[gesture.phase];
}

function signOf({ hand }: HandReading): string {
  if (!hand) return 'No hand';
  return hand.pose === null ? 'Unclear' : SIGN_NAMES[hand.pose];
}

export function cameraViewOf(gesture: GestureState, reading: HandReading, isBlocked: boolean, hasParkedWords: boolean): CameraViewState {
  const { hand, frameWidth, frameHeight } = reading;
  return {
    sign: signOf(reading),
    step: stepOf(gesture, reading, isBlocked, hasParkedWords),
    points: hand?.points ?? [],
    frameWidth,
    frameHeight,
    fingertipGap: hand?.measures.fingertipGap ?? null,
    fingerBends: hand?.measures.bends.map((bend) => BEND_NAMES[bend]) ?? [],
  };
}

export const LOG_HEADER = 'ms | read ms | step | sign | held sign, ms | tip gap | index middle ring little | thumb | fist gap | palm x y size | flags';

export function logLineOf(gesture: GestureState, { hand, atMs, readMs, frameWidth, frameHeight }: HandReading, isBlocked: boolean): string {
  const flags = [isBlocked && 'blocked', gesture.hasActedOnHold && 'acted', gesture.waitingPrompt && 'question', hand && !hand.isRaised && 'not raised'].filter(Boolean).join(' ');
  const start = `${Math.round(atMs)} | ${Math.round(readMs)} | ${gesture.phase}`;
  if (!hand) return `${start} | no hand | ${gesture.heldPose ?? '-'} ${Math.round(gesture.heldForMs)} | ${flags}`;
  const { fingertipGap, fingerReaches, thumbReach, fistThumbGap } = hand.measures;
  return [
    start,
    hand.pose ?? 'unclear',
    `${gesture.heldPose ?? '-'} ${Math.round(gesture.heldForMs)}`,
    fingertipGap.toFixed(2),
    fingerReaches.map((reach) => reach.toFixed(2)).join(' '),
    thumbReach.toFixed(2),
    fistThumbGap.toFixed(2),
    `${(hand.x / frameWidth).toFixed(2)} ${(hand.y / frameHeight).toFixed(2)} ${(hand.palmWidth / frameHeight).toFixed(2)}`,
    flags,
  ].join(' | ');
}
