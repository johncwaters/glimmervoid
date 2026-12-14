import { gripPoseOf, outcomeOfHeldPose } from './gesture-core.ts';
import type { GestureState } from './gesture-core.ts';
import type { CameraTrouble, DictationTrouble, Pose } from './gesture-types.ts';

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

export type DictationNotice = DictationTrouble | 'pack-ready' | 'pack-failed' | 'no-session-open' | 'no-session-chosen';

interface GestureBarFacts {
  gesture: Pick<GestureState, 'phase' | 'heldPose' | 'waitingPrompt' | 'wheel'>;
  isBlocked: boolean;
  sessionName: string;
  openSessionName: string;
  transcript: string;
  answeredQuestion: string;
  areWordsParked: boolean;
  isDelivering: boolean;
  cameraTrouble: CameraTrouble | null;
  dictationNotice: DictationNotice | null;
}

type HintRow = readonly [pose: Pose | null, poseName: string, action: string];

const MOVE_HINTS: readonly HintRow[] = [
  ['point-right', 'Point right', 'Next needing you'],
  ['pinch', 'Pinch', 'Move through sessions'],
  ['phone', 'Phone hand', 'Dictate'],
];
const ANSWER_HINTS: readonly HintRow[] = [
  ['thumb-up', 'Thumb up', 'Approve'],
  ['thumb-down', 'Thumb down', 'Deny'],
];
const PICK_UP_HINT: HintRow = ['fist', 'Fist', 'Pick up the words'];

const GRABBING_HINTS: readonly HintRow[] = [
  [null, 'Move up or down', 'Choose a session'],
  ['palm', 'Let go', 'Open it'],
  [null, 'Lower hand', 'Cancel'],
];

const DICTATION_HINTS: readonly HintRow[] = [
  ['phone', 'Phone hand', 'Type it'],
  ['fist', 'Fist', 'Pick up the words'],
];

const CARRYING_HINTS: readonly HintRow[] = [
  [null, 'Move up or down', 'Choose a session'],
  ['palm', 'Open hand', 'Type it there'],
  [null, 'Flick sideways', 'Put the words down'],
];

const PARKED_HINTS: readonly HintRow[] = [['palm', 'Open palm, then fist', 'Pick up the words']];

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
  'speech-failed': () => 'Dictation stopped working. Hold up an open palm and try again.',
  'session-asking': (sessionName) => `${sessionName} is asking you something. Answer it by hand.`,
  'terminal-reconnecting': (sessionName) => `${sessionName} is reconnecting. Dictate again once it is back.`,
  'session-starting': (sessionName) => `${sessionName} is not ready yet. Wait for it to start, then try again.`,
  'session-gone': (sessionName) => `${sessionName} has ended. Open another session, then dictate again.`,
  'no-session-chosen': () => 'No session was chosen. Move your fist to one before you open your hand.',
  'no-session-open': () => 'No session is open. Open one, then dictate again.',
};

function hintsFrom(rows: readonly HintRow[], { gesture, isBlocked }: GestureBarFacts): readonly GestureHint[] {
  if (isBlocked) return [];
  return rows.map(([pose, poseName, action]) => ({ pose: poseName, action, isHeld: pose !== null && pose === gesture.heldPose }));
}

function lightFrom({ gesture, isBlocked, areWordsParked }: GestureBarFacts): HoldLight | null {
  if (isBlocked) return null;
  const gripPose = gripPoseOf(gesture);
  if (gripPose !== null) return { pose: gripPose, fillMs: 0 };
  const outcome = outcomeOfHeldPose(gesture, areWordsParked);
  return gesture.heldPose === null || !outcome ? null : { pose: gesture.heldPose, fillMs: outcome.holdMs };
}

function askedOf({ gesture: { phase, waitingPrompt }, isBlocked, isDelivering }: GestureBarFacts): string | null {
  if (phase !== 'engaged' || isBlocked || isDelivering || waitingPrompt === null || waitingPrompt === 'by-hand') return null;
  return waitingPrompt.kind === 'permission' ? waitingPrompt.summary : null;
}

function engagedHintsOf(facts: GestureBarFacts): readonly GestureHint[] {
  const firstRows = askedOf(facts) === null ? [] : ANSWER_HINTS;
  return hintsFrom([...firstRows, ...MOVE_HINTS, ...(facts.areWordsParked ? [PICK_UP_HINT] : [])], facts);
}

function engagedStatusOf(facts: GestureBarFacts): string {
  const { isBlocked, isDelivering, sessionName, openSessionName, dictationNotice } = facts;
  if (isDelivering) return `Typing into ${sessionName}`;
  if (dictationNotice) return DICTATION_NOTICE_TEXT[dictationNotice](sessionName);
  if (askedOf(facts) !== null) return `${openSessionName} asks to run`;
  return isBlocked ? 'Hand on. Close the dialog to use it.' : 'Hand on';
}

function restingStatusOf({ gesture, isBlocked, isDelivering, areWordsParked, sessionName, dictationNotice }: GestureBarFacts): string | null {
  if (isDelivering) return `Typing into ${sessionName}`;
  if (dictationNotice) return DICTATION_NOTICE_TEXT[dictationNotice](sessionName);
  if (areWordsParked) return 'Words put down';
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
  const { gesture, isBlocked, sessionName, transcript, areWordsParked, cameraTrouble, dictationNotice } = facts;
  const light = lightFrom(facts);
  const download = dictationNotice === null || facts.isDelivering ? null : DOWNLOAD_BY_NOTICE[dictationNotice] ?? null;
  if (gesture.phase === 'failed' && cameraTrouble) return { status: CAMERA_TROUBLE_TEXT[cameraTrouble], asked: '', hints: [], transcript, isTrouble: true, download: null, light };
  if (gesture.phase === 'dictating') return { status: `Listening for ${sessionName}`, asked: facts.answeredQuestion, hints: hintsFrom(DICTATION_HINTS, facts), transcript, isTrouble: false, download: null, light };
  if (gesture.phase === 'grabbing') return { status: `Choosing: ${sessionName}`, asked: '', hints: hintsFrom(GRABBING_HINTS, facts), transcript: '', isTrouble: false, download: null, light };
  if (gesture.phase === 'carrying') return { status: sessionName ? `Carrying words for ${sessionName}` : 'Carrying words. Move to choose a session.', asked: '', hints: hintsFrom(CARRYING_HINTS, facts), transcript, isTrouble: false, download: null, light };
  if (gesture.phase === 'engaged') {
    return { status: engagedStatusOf(facts), asked: askedOf(facts) ?? '', hints: engagedHintsOf(facts), transcript, isTrouble: isNoticeTrouble(dictationNotice) && !isBlocked, download, light };
  }
  const status = restingStatusOf(facts);
  if (status === null) return null;
  return { status, asked: '', hints: areWordsParked ? hintsFrom(PARKED_HINTS, facts) : [], transcript, isTrouble: isNoticeTrouble(dictationNotice), download, light };
}
