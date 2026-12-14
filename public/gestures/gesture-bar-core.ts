import { holdMsOfHeldPose, isMovingWithFist } from './gesture-core.ts';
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
  hints: readonly GestureHint[];
  transcript: string;
  isTrouble: boolean;
  light: HoldLight | null;
}

export type DictationNotice = DictationTrouble | 'no-session-open' | 'no-session-chosen';

interface GestureBarFacts {
  gesture: Pick<GestureState, 'phase' | 'heldPose'>;
  isBlocked: boolean;
  sessionName: string;
  transcript: string;
  areWordsParked: boolean;
  isDelivering: boolean;
  cameraTrouble: CameraTrouble | null;
  dictationNotice: DictationNotice | null;
}

type HintRow = readonly [pose: Pose | null, poseName: string, action: string];

const MOVE_HINTS: readonly HintRow[] = [
  ['point', 'Point up', 'Next session needing you'],
  ['victory', 'Victory', 'Dictate'],
];
const GRAB_HINT: HintRow = ['fist', 'Fist', 'Grab the session list'];
const PICK_UP_HINT: HintRow = ['fist', 'Fist', 'Pick up the words'];

const GRABBING_HINTS: readonly HintRow[] = [
  [null, 'Move up or down', 'Choose a session'],
  ['palm', 'Open hand', 'Open it'],
  [null, 'Lower hand', 'Cancel'],
];

const DICTATION_HINTS: readonly HintRow[] = [
  ['victory', 'Victory', 'Type it'],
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

const DICTATION_NOTICE_TEXT: Readonly<Record<DictationNotice, (sessionName: string) => string>> = {
  unsupported: () => 'Dictation needs Chrome or Edge 139 or newer on a computer.',
  'pack-missing': () => 'The speech pack is missing. Turn Camera gestures off and on again to download it.',
  'pack-downloading': () => 'The speech pack is still downloading. Dictate again in a few minutes.',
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

function lightFrom({ gesture, isBlocked }: GestureBarFacts): HoldLight | null {
  if (isBlocked) return null;
  if (isMovingWithFist(gesture)) return { pose: 'fist', fillMs: 0 };
  const fillMs = holdMsOfHeldPose(gesture);
  return gesture.heldPose === null || fillMs === null ? null : { pose: gesture.heldPose, fillMs };
}

function engagedStatusOf({ isBlocked, isDelivering, sessionName, dictationNotice }: GestureBarFacts): string {
  if (isDelivering) return `Typing into ${sessionName}`;
  if (dictationNotice) return DICTATION_NOTICE_TEXT[dictationNotice](sessionName);
  return isBlocked ? 'Hand on. Close the dialog to use it.' : 'Hand on';
}

function restingStatusOf({ gesture, isBlocked, isDelivering, areWordsParked, sessionName, dictationNotice }: GestureBarFacts): string | null {
  if (isDelivering) return `Typing into ${sessionName}`;
  if (dictationNotice) return DICTATION_NOTICE_TEXT[dictationNotice](sessionName);
  if (areWordsParked) return 'Words put down';
  return !isBlocked && gesture.phase === 'idle' && gesture.heldPose === 'palm' ? 'Keep your palm up' : null;
}

export function gestureBarViewOf(facts: GestureBarFacts): GestureBarView | null {
  const { gesture, isBlocked, sessionName, transcript, areWordsParked, cameraTrouble, dictationNotice } = facts;
  const light = lightFrom(facts);
  if (gesture.phase === 'failed' && cameraTrouble) return { status: CAMERA_TROUBLE_TEXT[cameraTrouble], hints: [], transcript, isTrouble: true, light };
  if (gesture.phase === 'dictating') return { status: `Listening for ${sessionName}`, hints: hintsFrom(DICTATION_HINTS, facts), transcript, isTrouble: false, light };
  if (gesture.phase === 'grabbing') return { status: `Choosing: ${sessionName}`, hints: hintsFrom(GRABBING_HINTS, facts), transcript: '', isTrouble: false, light };
  if (gesture.phase === 'carrying') return { status: sessionName ? `Carrying words for ${sessionName}` : 'Carrying words. Move to choose a session.', hints: hintsFrom(CARRYING_HINTS, facts), transcript, isTrouble: false, light };
  if (gesture.phase === 'engaged') {
    const hints = hintsFrom([...MOVE_HINTS, areWordsParked ? PICK_UP_HINT : GRAB_HINT], facts);
    return { status: engagedStatusOf(facts), hints, transcript, isTrouble: dictationNotice !== null && !isBlocked, light };
  }
  const status = restingStatusOf(facts);
  if (status === null) return null;
  return { status, hints: areWordsParked ? hintsFrom(PARKED_HINTS, facts) : [], transcript, isTrouble: dictationNotice !== null, light };
}
