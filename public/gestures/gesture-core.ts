import type { ResolvedDashboardShortcut } from '../shortcuts-core.ts';
import type { HandReading, Pose } from './gesture-types.ts';

const PALM_HOLD_MS = 800;
const POSE_HOLD_MS = 500;
const HAND_LOST_GRACE_MS = 1000;
const POSE_SCORE_FLOOR = 0.5;
const ATTENTIVE_FRAMES_PER_SECOND = 10;
const RESTING_FRAMES_PER_SECOND = 4;
const AGREEMENT_FRAME_COUNT = 3;
const AGREEMENT_MAJORITY = 2;

type GesturePhase = 'off' | 'starting' | 'idle' | 'engaged' | 'dictating' | 'failed';

interface PoseFrame {
  pose: Pose | null;
  atMs: number;
}

export interface GestureState {
  phase: GesturePhase;
  heldPose: Pose | null;
  heldSinceMs: number;
  hasActedOnHold: boolean;
  isHandInView: boolean;
  handLastSeenMs: number;
  recentFrames: readonly PoseFrame[];
}

export type GestureEvent =
  | { kind: 'frame'; reading: HandReading; isBlocked: boolean }
  | { kind: 'switched-on' | 'ready' | 'trouble' | 'dictation-ended' | 'tab-hidden' | 'switched-off' };

export type GestureEffect =
  | { kind: 'shortcut'; shortcut: ResolvedDashboardShortcut }
  | { kind: 'start-dictation' | 'finish-dictation' | 'discard-dictation' };

interface GestureStep {
  state: GestureState;
  effects: readonly GestureEffect[];
}

interface PoseOutcome {
  phase: GesturePhase;
  effects: readonly GestureEffect[];
}

const POSE_OUTCOMES_BY_PHASE: Partial<Record<GesturePhase, Partial<Record<Pose, PoseOutcome>>>> = {
  idle: {
    Open_Palm: { phase: 'engaged', effects: [] },
  },
  engaged: {
    Pointing_Up: { phase: 'engaged', effects: [{ kind: 'shortcut', shortcut: { action: 'next-attention', step: 0 } }] },
    Thumb_Up: { phase: 'engaged', effects: [{ kind: 'shortcut', shortcut: { action: 'rail-step', step: -1 } }] },
    Thumb_Down: { phase: 'engaged', effects: [{ kind: 'shortcut', shortcut: { action: 'rail-step', step: 1 } }] },
    Victory: { phase: 'dictating', effects: [{ kind: 'start-dictation' }] },
  },
  dictating: {
    Victory: { phase: 'dictating', effects: [{ kind: 'finish-dictation' }] },
    Closed_Fist: { phase: 'idle', effects: [{ kind: 'discard-dictation' }] },
  },
};

export const GESTURES_OFF: GestureState = {
  phase: 'off',
  heldPose: null,
  heldSinceMs: 0,
  hasActedOnHold: false,
  isHandInView: false,
  handLastSeenMs: 0,
  recentFrames: [],
};

export function isCameraWanted({ phase }: GestureState): boolean {
  return phase !== 'off' && phase !== 'failed';
}

export function framesPerSecondFor({ phase, isHandInView }: GestureState): number {
  return isHandInView || phase === 'dictating' ? ATTENTIVE_FRAMES_PER_SECOND : RESTING_FRAMES_PER_SECOND;
}

function unchanged(state: GestureState): GestureStep {
  return { state, effects: [] };
}

function stopWith(state: GestureState, phase: 'off' | 'failed'): GestureStep {
  return { state: { ...GESTURES_OFF, phase }, effects: state.phase === 'dictating' ? [{ kind: 'discard-dictation' }] : [] };
}

function framesAgreeing(frames: readonly PoseFrame[], pose: Pose | null): readonly PoseFrame[] {
  return frames.filter((frame) => frame.pose === pose);
}

function agreedPoseOf(frames: readonly PoseFrame[]): Pose | null {
  return frames.find(({ pose }) => framesAgreeing(frames, pose).length >= AGREEMENT_MAJORITY)?.pose ?? null;
}

function withReading(state: GestureState, reading: HandReading): GestureState {
  const pose = reading.hasHand && reading.score >= POSE_SCORE_FLOOR ? reading.pose : null;
  const isRecent = ({ atMs }: PoseFrame) => reading.atMs - atMs <= HAND_LOST_GRACE_MS;
  const countedFrames = state.recentFrames.filter((frame) => state.hasActedOnHold || isRecent(frame));
  const recentFrames = [...countedFrames, { pose, atMs: reading.atMs }].slice(-AGREEMENT_FRAME_COUNT);
  const seen = {
    ...state,
    recentFrames,
    isHandInView: reading.hasHand,
    handLastSeenMs: reading.hasHand ? reading.atMs : state.handLastSeenMs,
  };
  const heldPose = agreedPoseOf(recentFrames);
  if (heldPose === state.heldPose) return seen;
  return { ...seen, heldPose, heldSinceMs: framesAgreeing(recentFrames, heldPose).find(isRecent)?.atMs ?? reading.atMs, hasActedOnHold: false };
}

function advanceFrame(state: GestureState, reading: HandReading, isBlocked: boolean): GestureStep {
  if (state.phase === 'off' || state.phase === 'starting' || state.phase === 'failed') return unchanged(state);
  const seen = withReading(state, reading);
  if (seen.phase === 'engaged' && reading.atMs - seen.handLastSeenMs >= HAND_LOST_GRACE_MS) return unchanged({ ...seen, phase: 'idle' });
  if (isBlocked) return unchanged({ ...seen, hasActedOnHold: seen.heldPose !== null });
  const { heldPose } = seen;
  if (heldPose === null || seen.hasActedOnHold || seen.recentFrames.at(-1)?.pose !== heldPose) return unchanged(seen);
  if (reading.atMs - seen.heldSinceMs < (heldPose === 'Open_Palm' ? PALM_HOLD_MS : POSE_HOLD_MS)) return unchanged(seen);
  const outcome = POSE_OUTCOMES_BY_PHASE[seen.phase]?.[heldPose];
  if (!outcome) return unchanged(seen);
  return { state: { ...seen, phase: outcome.phase, hasActedOnHold: true }, effects: outcome.effects };
}

export function advanceGesture(state: GestureState, event: GestureEvent): GestureStep {
  switch (event.kind) {
    case 'frame':
      return advanceFrame(state, event.reading, event.isBlocked);
    case 'switched-on':
      return unchanged(state.phase === 'off' ? { ...GESTURES_OFF, phase: 'starting' } : state);
    case 'ready':
      return unchanged(state.phase === 'starting' ? { ...state, phase: 'idle' } : state);
    case 'dictation-ended':
      return unchanged(state.phase === 'dictating' ? { ...state, phase: 'idle' } : state);
    case 'trouble':
      return state.phase === 'off' ? unchanged(state) : stopWith(state, 'failed');
    case 'tab-hidden':
    case 'switched-off':
      return stopWith(state, 'off');
  }
}
