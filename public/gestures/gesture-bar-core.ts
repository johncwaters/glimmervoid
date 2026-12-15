import { gripPoseOf, outcomeOfHeldPose } from './gesture-core.ts';
import type { GestureState } from './gesture-core.ts';
import type { CameraTrouble, Pose, PromptTrouble } from './gesture-types.ts';

interface GestureHint {
  pose: string;
  action: string;
  isHeld: boolean;
}

interface HoldLight {
  pose: Pose;
  fillMs: number;
}

export interface GestureBarView {
  status: string;
  asked: string;
  hints: readonly GestureHint[];
  transcript: string;
  isTrouble: boolean;
  download: 'offered' | 'running' | null;
  light: HoldLight | null;
}

export type DictationNotice = PromptTrouble | 'pack-ready' | 'pack-failed';

interface GestureBarFacts {
  gesture: Pick<GestureState, 'phase' | 'heldPose' | 'waitingPrompt' | 'wheel'>;
  isBlocked: boolean;
  sessionName: string;
  openSessionName: string;
  transcript: string;
  answeredQuestion: string;
  wordsTrouble: PromptTrouble | null;
  isDelivering: boolean;
  cameraTrouble: CameraTrouble | null;
  dictationNotice: DictationNotice | null;
}

type HintRow = readonly [pose: Pose | null, poseName: string, action: string];

const START_HINTS: readonly HintRow[] = [
  ['palm', 'Open palm', 'Hand on'],
];

const MOVE_HINTS: readonly HintRow[] = [
  ['point-right', 'Point right', 'Next needing you'],
  ['pinch', 'Pinch', 'Move through sessions'],
  ['phone', 'Phone hand', 'Dictate'],
];
const ANSWER_HINTS: readonly HintRow[] = [
  ['thumb-up', 'Thumb up', 'Approve'],
  ['thumb-down', 'Thumb down', 'Deny'],
];

const WHEEL_GUIDE_ROWS: readonly HintRow[] = [
  ['pinch', 'Pinch', 'Open the answers'],
  [null, 'Lean', 'Aim at one'],
  ['pinch', 'Pinch', 'Take it'],
  [null, 'Let go', 'Answer'],
];

const GRABBING_HINTS: readonly HintRow[] = [
  [null, 'Move up or down', 'Choose a session'],
  ['palm', 'Let go', 'Open it'],
  [null, 'Lower hand', 'Cancel'],
];

const DICTATION_HINTS: readonly HintRow[] = [
  ['phone', 'Phone hand', 'Send'],
];

interface GestureGuideGroup {
  title: string;
  rows: readonly { pose: string; action: string }[];
}

function guideGroup(title: string, rows: readonly HintRow[]): GestureGuideGroup {
  return { title, rows: rows.map(([, pose, action]) => ({ pose, action })) };
}

export const GESTURE_GUIDE: readonly GestureGuideGroup[] = [
  guideGroup('Gestures', [...START_HINTS, ...MOVE_HINTS]),
  guideGroup('When a session asks', ANSWER_HINTS),
  guideGroup('When a session asks a question', WHEEL_GUIDE_ROWS),
  guideGroup('Holding a session', GRABBING_HINTS),
  guideGroup('Dictating', DICTATION_HINTS),
];

const CAMERA_TROUBLE_TEXT: Readonly<Record<CameraTrouble, string>> = {
  'insecure-address': 'The camera needs a secure address. Open Glimmervoid over HTTPS or on localhost.',
  'camera-blocked': 'Camera is blocked. Allow it in the browser, then turn Camera gestures off and on again.',
  'camera-missing': 'No camera found. Connect one, then turn Camera gestures off and on again.',
  'camera-busy': 'Another app is using the camera. Close it there, then turn Camera gestures off and on again.',
  'model-failed': 'Hand reading stopped working. Turn Camera gestures off and on again, or reload the page.',
};

export const DICTATION_NOTICE_TEXT: Readonly<Record<DictationNotice, (sessionName: string) => string>> = {
  unsupported: () => 'Dictation needs Chrome or Edge 139, Firefox 160, or newer, on a computer.',
  'pack-missing': () => 'The speech pack is missing.',
  'pack-downloading': () => 'The speech pack is downloading.',
  'pack-ready': () => 'The speech pack is ready. Dictate again.',
  'pack-failed': () => 'The speech pack did not download.',
  'language-unsupported': () => `This browser has no on-device speech for ${navigator.language}. Change the browser language to dictate.`,
  'microphone-blocked': () => 'Microphone is blocked. Allow it in the browser, then dictate again.',
  'microphone-missing': () => 'No microphone found. Connect one, then dictate again.',
  'speech-failed': () => 'Dictation stopped working. Hold up an open palm and try again.',
  'engine-missing': () => 'Whisper is not installed. Install it in Settings, under Dictation.',
  'engine-failed': () => 'Whisper stopped working. Test it in Settings, under Dictation.',
  'session-asking': (sessionName) => `${sessionName} is asking you something. Answer it by hand.`,
  'terminal-reconnecting': (sessionName) => `${sessionName} is reconnecting.`,
  'session-starting': (sessionName) => `${sessionName} is not ready yet. Wait for it to start.`,
  'session-gone': (sessionName) => `${sessionName} has ended. Open another session.`,
  'no-session-open': () => 'No session is open. Open one.',
};

function hintsFrom(rows: readonly HintRow[], { gesture, isBlocked }: GestureBarFacts): readonly GestureHint[] {
  if (isBlocked) return [];
  return rows.map(([pose, poseName, action]) => ({ pose: poseName, action, isHeld: pose !== null && pose === gesture.heldPose }));
}

function lightFrom({ gesture, isBlocked }: GestureBarFacts): HoldLight | null {
  if (isBlocked) return null;
  const gripPose = gripPoseOf(gesture);
  if (gripPose !== null) return { pose: gripPose, fillMs: 0 };
  const outcome = outcomeOfHeldPose(gesture);
  return gesture.heldPose === null || !outcome ? null : { pose: gesture.heldPose, fillMs: outcome.holdMs };
}

function askedOf({ gesture: { phase, waitingPrompt }, isBlocked, isDelivering }: GestureBarFacts): string | null {
  if (phase !== 'engaged' || isBlocked || isDelivering || waitingPrompt === null || waitingPrompt === 'by-hand') return null;
  return waitingPrompt.kind === 'permission' ? waitingPrompt.summary : null;
}

function engagedHintsOf(facts: GestureBarFacts): readonly GestureHint[] {
  const heldMoveRows = MOVE_HINTS.filter(([pose]) => pose !== null && pose === facts.gesture.heldPose);
  const firstRows = askedOf(facts) === null ? [] : ANSWER_HINTS;
  return hintsFrom([...firstRows, ...heldMoveRows], facts);
}

function engagedStatusOf(facts: GestureBarFacts): string {
  const { isBlocked, isDelivering, sessionName, openSessionName, wordsTrouble, dictationNotice } = facts;
  if (isDelivering) return `Typing into ${openSessionName}`;
  if (dictationNotice) return DICTATION_NOTICE_TEXT[dictationNotice](sessionName);
  if (askedOf(facts) !== null) return `${openSessionName} asks to run`;
  if (wordsTrouble) return DICTATION_NOTICE_TEXT[wordsTrouble](openSessionName);
  return isBlocked ? 'Hand on. Close the dialog to use it.' : 'Hand on';
}

function restingStatusOf({ gesture, isBlocked, isDelivering, wordsTrouble, sessionName, openSessionName, dictationNotice }: GestureBarFacts): string | null {
  if (isDelivering) return `Typing into ${openSessionName}`;
  if (dictationNotice) return DICTATION_NOTICE_TEXT[dictationNotice](sessionName);
  if (wordsTrouble) return DICTATION_NOTICE_TEXT[wordsTrouble](openSessionName);
  return !isBlocked && gesture.phase === 'idle' && gesture.heldPose === 'palm' ? 'Keep your palm up' : null;
}

const DOWNLOAD_BY_NOTICE: Partial<Record<DictationNotice, 'offered' | 'running'>> = {
  'pack-missing': 'offered',
  'pack-downloading': 'running',
  'pack-failed': 'offered',
};

export function doesNoticeStay(notice: DictationNotice): boolean {
  return notice in DOWNLOAD_BY_NOTICE;
}

function isNoticeTrouble(notice: DictationNotice | null): boolean {
  return notice !== null && notice !== 'pack-ready' && notice !== 'pack-downloading';
}

export function gestureBarViewOf(facts: GestureBarFacts): GestureBarView | null {
  const { gesture, isBlocked, sessionName, openSessionName, transcript, wordsTrouble, cameraTrouble, dictationNotice } = facts;
  const isTrouble = wordsTrouble !== null || isNoticeTrouble(dictationNotice);
  const light = lightFrom(facts);
  const download = dictationNotice === null || facts.isDelivering ? null : DOWNLOAD_BY_NOTICE[dictationNotice] ?? null;
  if (gesture.phase === 'failed' && cameraTrouble) return { status: CAMERA_TROUBLE_TEXT[cameraTrouble], asked: '', hints: [], transcript, isTrouble: true, download: null, light };
  if (gesture.phase === 'dictating') return { status: `Listening for ${openSessionName}`, asked: facts.answeredQuestion, hints: hintsFrom(DICTATION_HINTS, facts), transcript, isTrouble: false, download: null, light };
  if (gesture.phase === 'grabbing') return { status: `Choosing: ${sessionName}`, asked: '', hints: hintsFrom(GRABBING_HINTS, facts), transcript: '', isTrouble: false, download: null, light };
  if (gesture.phase === 'engaged') {
    return { status: engagedStatusOf(facts), asked: askedOf(facts) ?? '', hints: engagedHintsOf(facts), transcript, isTrouble: isTrouble && !isBlocked, download, light };
  }
  const status = restingStatusOf(facts);
  if (status === null) return null;
  return { status, asked: '', hints: [], transcript, isTrouble, download, light };
}
