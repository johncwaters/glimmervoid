import type { GestureState } from './gesture-core.ts';
import type { CameraTrouble, DictationTrouble, Pose } from './gesture-types.ts';

interface GestureHint {
  pose: string;
  action: string;
  isHeld: boolean;
}

export interface GestureBarView {
  status: string;
  hints: readonly GestureHint[];
  transcript: string;
  isTrouble: boolean;
}

export type DictationNotice = DictationTrouble | 'no-session-open';

interface GestureBarFacts {
  gesture: Pick<GestureState, 'phase' | 'heldPose'>;
  isBlocked: boolean;
  sessionName: string;
  transcript: string;
  cameraTrouble: CameraTrouble | null;
  dictationNotice: DictationNotice | null;
}

type HintRow = readonly [pose: Pose, poseName: string, action: string];

const MOVE_HINTS: readonly HintRow[] = [
  ['Pointing_Up', 'Point up', 'Next session needing you'],
  ['Victory', 'Victory', 'Dictate'],
  ['Thumb_Up', 'Thumb up', 'Session above'],
  ['Thumb_Down', 'Thumb down', 'Session below'],
];

const DICTATION_HINTS: readonly HintRow[] = [
  ['Victory', 'Victory', 'Type it'],
  ['Closed_Fist', 'Fist', 'Discard'],
];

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
  'session-gone': (sessionName) => `${sessionName} has ended. Open another session, then dictate again.`,
  'no-session-open': () => 'No session is open. Open one, then dictate again.',
};

function hintsFrom(rows: readonly HintRow[], { gesture, isBlocked }: GestureBarFacts): readonly GestureHint[] {
  if (isBlocked) return [];
  return rows.map(([pose, poseName, action]) => ({ pose: poseName, action, isHeld: pose === gesture.heldPose }));
}

export function gestureBarViewOf(facts: GestureBarFacts): GestureBarView | null {
  const { gesture, isBlocked, sessionName, transcript, cameraTrouble, dictationNotice } = facts;
  if (gesture.phase === 'failed' && cameraTrouble) return { status: CAMERA_TROUBLE_TEXT[cameraTrouble], hints: [], transcript: '', isTrouble: true };
  if (gesture.phase === 'dictating') return { status: `Listening for ${sessionName}`, hints: hintsFrom(DICTATION_HINTS, facts), transcript, isTrouble: false };
  if (gesture.phase === 'engaged') return { status: isBlocked ? 'Hand on. Close the dialog to use it.' : 'Hand on', hints: hintsFrom(MOVE_HINTS, facts), transcript: '', isTrouble: false };
  if (dictationNotice) return { status: DICTATION_NOTICE_TEXT[dictationNotice](sessionName), hints: [], transcript, isTrouble: true };
  return null;
}
