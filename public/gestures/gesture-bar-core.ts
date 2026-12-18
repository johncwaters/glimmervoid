import { choicesOf, gripPoseOf, outcomeOfHeldPose } from './gesture-core.ts';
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

export interface GestureBarDetail {
  notice: string;
  hints: readonly GestureHint[];
  transcript: string;
  isTrouble: boolean;
  download: 'offered' | 'running' | null;
}

export interface GestureBarView {
  status: string;
  light: HoldLight | null;
  detail: GestureBarDetail | null;
}

export type DictationNotice = PromptTrouble | 'pack-ready' | 'pack-failed';

interface GestureBarFacts {
  gesture: GestureState;
  isBlocked: boolean;
  sessionName: string;
  openSessionName: string;
  transcript: string;
  boundSessionName: string;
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
  ['pinch', 'Hold pinch at center', 'Move through sessions'],
  ['fist', 'Fist', 'Dictate'],
  [null, 'Tap thumb to index', 'Next needing you'],
  [null, 'Flick up', 'New session'],
  [null, 'Down + tap', 'Close session'],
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
  ['thumb-up', 'Thumb up', 'Send'],
  ['thumb-down', 'Thumb down', 'Scrap'],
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
  'session-left': (sessionName) => `Open ${sessionName} to send.`,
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

function isAskingToRun({ gesture: { phase, waitingPrompt }, isBlocked, isDelivering }: GestureBarFacts): boolean {
  if (phase !== 'engaged' || isBlocked || isDelivering || waitingPrompt === null || waitingPrompt === 'by-hand') return false;
  return waitingPrompt.kind === 'permission';
}

function engagedHintsOf(facts: GestureBarFacts): readonly GestureHint[] {
  const heldMoveRows = MOVE_HINTS.filter(([pose]) => pose !== null && pose === facts.gesture.heldPose);
  const firstRows = isAskingToRun(facts) ? ANSWER_HINTS : [];
  const { gesture } = facts;
  const selection = gesture.selection;
  if (!selection || facts.isBlocked) return hintsFrom([...firstRows, ...heldMoveRows], facts);
  const rows = choicesOf(gesture).filter(({ row }) => Math.abs(row - selection.row) <= 1);
  return hintsFrom(firstRows, facts).concat(rows.map(({ label, row }) => ({
    pose: row === selection.row ? 'Tap' : row < selection.row ? 'Up' : 'Down',
    action: label,
    isHeld: row === selection.row,
  })));
}

function wordsTroubleText(trouble: PromptTrouble, { openSessionName, boundSessionName }: GestureBarFacts): string {
  return DICTATION_NOTICE_TEXT[trouble](trouble === 'session-left' ? boundSessionName : openSessionName);
}

function engagedNoticeOf(facts: GestureBarFacts): string {
  const { isBlocked, sessionName, wordsTrouble, dictationNotice } = facts;
  if (dictationNotice) return DICTATION_NOTICE_TEXT[dictationNotice](sessionName);
  if (wordsTrouble) return wordsTroubleText(wordsTrouble, facts);
  return isBlocked ? 'Close the dialog to use gestures.' : '';
}

function restingNoticeOf(facts: GestureBarFacts): string {
  const { wordsTrouble, sessionName, dictationNotice } = facts;
  if (dictationNotice) return DICTATION_NOTICE_TEXT[dictationNotice](sessionName);
  return wordsTrouble ? wordsTroubleText(wordsTrouble, facts) : '';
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

const STATUS_BY_PHASE: Readonly<Record<Exclude<GestureState['phase'], 'off'>, string>> = {
  starting: 'Starting',
  failed: 'Stopped',
  idle: 'Raise palm',
  engaged: 'Hand on',
  grabbing: 'Choosing',
  answering: 'Answering',
  dictating: 'Listening',
};

function statusOf({ gesture, isBlocked }: GestureBarFacts, phase: keyof typeof STATUS_BY_PHASE): string {
  const isPalmRising = phase === 'idle' && !isBlocked && gesture.heldPose === 'palm';
  return isPalmRising ? 'Keep palm up' : STATUS_BY_PHASE[phase];
}

function detailOf(facts: GestureBarFacts): GestureBarDetail {
  const { gesture, isBlocked, transcript, wordsTrouble, cameraTrouble, dictationNotice } = facts;
  const isTrouble = wordsTrouble !== null || isNoticeTrouble(dictationNotice);
  const download = dictationNotice === null || facts.isDelivering ? null : DOWNLOAD_BY_NOTICE[dictationNotice] ?? null;
  const quiet: GestureBarDetail = { notice: '', hints: [], transcript, isTrouble: false, download: null };
  switch (gesture.phase) {
    case 'failed':
      return cameraTrouble ? { ...quiet, notice: CAMERA_TROUBLE_TEXT[cameraTrouble], isTrouble: true } : quiet;
    case 'dictating':
      return { ...quiet, hints: hintsFrom(DICTATION_HINTS, facts) };
    case 'grabbing':
      return { ...quiet, transcript: '', hints: hintsFrom(GRABBING_HINTS, facts) };
    case 'engaged':
      return { notice: engagedNoticeOf(facts), hints: engagedHintsOf(facts), transcript, isTrouble: isTrouble && !isBlocked, download };
    default:
      return { ...quiet, notice: restingNoticeOf(facts), isTrouble, download };
  }
}

function isDetailEmpty({ notice, hints, transcript, download }: GestureBarDetail): boolean {
  return !notice && hints.length === 0 && !transcript && download === null;
}

export function gestureBarViewOf(facts: GestureBarFacts, isWheelOpen: boolean): GestureBarView | null {
  const { phase } = facts.gesture;
  if (phase === 'off') return null;
  const detail = detailOf(facts);
  return { status: statusOf(facts, phase), light: lightFrom(facts), detail: isWheelOpen || isDetailEmpty(detail) ? null : detail };
}
