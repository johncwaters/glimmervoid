import { STATES } from '#shared/states.ts';
import { runDashboardShortcut } from '../boot/shortcuts-dispatch.ts';
import { aimedSessionInRail, aimInRail, getFocusedSessionId, leanAimInRail, openAimedSession, roomInRail, stopAimingInRail } from '../focus-view/focus-view.ts';
import { isPhoneLayout } from '../form-factor.ts';
import { playInterfaceSound } from '../interface-sound/interface-sound.ts';
import { findSessionUi, sessionName } from '../session-card/card-registry.ts';
import { isModalOpen } from '../session-card/modal.ts';
import answerTerminalPromptAction from '../state/actions/answer-terminal-prompt.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { isCameraGesturesEnabled } from '../ui-prefs.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { mountCameraLight } from './CameraLight.tsx';
import type { CameraLightState } from './CameraLight.tsx';
import { closeCameraView, mountCameraView, noteReading, showCameraStream } from './CameraView.tsx';
import { mountAnswerWheel } from './AnswerWheel.tsx';
import { answerWheelViewOf, questionOf } from './answer-wheel-core.ts';
import type { AnswerWheelView } from './answer-wheel-core.ts';
import { mountGestureBar } from './GestureBar.tsx';
import { installSpeechPack, startDictation, typeIntoPrompt, waitForQuestionToClose } from './dictation.ts';
import { DICTATION_NOTICE_TEXT, doesNoticeStay, gestureBarViewOf } from './gesture-bar-core.ts';
import type { DictationNotice, GestureBarView } from './gesture-bar-core.ts';
import { advanceGesture, framesPerSecondFor, GESTURES_OFF, isCameraWanted } from './gesture-core.ts';
import type { GestureEffect, GestureEvent } from './gesture-core.ts';
import type { CameraTrouble, Dictation, DictationOutcome, DictationTrouble, HandCamera, SpeechPackOutcome, TerminalQuestion, WaitingPrompt } from './gesture-types.ts';
import { startHandCamera } from './hand-camera.ts';

const DICTATION_NOTICE_MS = 8000;
const PARKED_WORDS_MS = 30_000;

const NOTICE_BY_PACK_OUTCOME: Readonly<Record<SpeechPackOutcome, DictationNotice>> = {
  ready: 'pack-ready',
  failed: 'pack-failed',
  unsupported: 'unsupported',
  'language-unsupported': 'language-unsupported',
};

interface CameraRun {
  camera: HandCamera | null;
  framesPerSecond: number | null;
}

interface DictationRun {
  dictation: Dictation | null;
  isFinishing: boolean;
}

interface SpokenWords {
  sessionId: string;
  text: string;
  answeredQuestion: TerminalQuestion | null;
  phase: 'in-hand' | 'typing' | 'parked';
}

const cameraLightState = createSyncedSignal<CameraLightState | null>(null);
const wheelView = createSyncedSignal<AnswerWheelView | null>(null);
const barView = createSyncedSignal<GestureBarView | null>(null);
let gesture = GESTURES_OFF;
let cameraRun: CameraRun | null = null;
let dictationRun: DictationRun | null = null;
let cameraTrouble: CameraTrouble | null = null;
let dictationNotice: DictationNotice | null = null;
let dictationNoticeTimer: number | undefined;
let words: SpokenWords | null = null;
let parkedWordsTimer: number | undefined;
let targetSessionId: string | null = null;
let targetSessionName = '';
let hasMounted = false;

function wheelViewNow(): AnswerWheelView | null {
  const question = questionOf(gesture.waitingPrompt);
  if (!question || isModalOpen() || words?.phase === 'typing') return null;
  if (gesture.phase !== 'answering' && gesture.phase !== 'engaged') return null;
  const notice = dictationNotice === null || dictationNotice === 'session-asking' ? '' : DICTATION_NOTICE_TEXT[dictationNotice](targetSessionName);
  return answerWheelViewOf(question, gesture.wheel, notice);
}

function refreshWheel() {
  const nextView = wheelViewNow();
  if (JSON.stringify(nextView) !== JSON.stringify(wheelView.peek())) wheelView.update(nextView);
}

function refreshBar() {
  refreshWheel();
  const nextView = wheelView.peek() ? null : gestureBarViewOf({
    gesture,
    isBlocked: isModalOpen(),
    sessionName: targetSessionName,
    openSessionName: shownNameOf(getFocusedSessionId()),
    transcript: words?.text ?? '',
    answeredQuestion: words?.answeredQuestion?.question ?? '',
    areWordsParked: words?.phase === 'parked',
    isDelivering: words?.phase === 'typing',
    cameraTrouble,
    dictationNotice,
  });
  if (JSON.stringify(nextView) !== JSON.stringify(barView.peek())) barView.update(nextView);
}

function shownNameOf(sessionId: string | null): string {
  const sessionUi = findSessionUi(sessionId);
  return sessionUi ? sessionUi.taskTitle || sessionName(sessionUi) : '';
}

function waitingPromptOfOpenSession(): WaitingPrompt | null {
  const sessionId = getFocusedSessionId();
  const record = sessionId === null ? undefined : sessionsCollection.state.byId[sessionId];
  return record?.state === STATES.WAITING ? record.terminalPrompt ?? 'by-hand' : null;
}

function aimAt(sessionId: string | null) {
  targetSessionId = sessionId;
  targetSessionName = shownNameOf(sessionId);
}

function clearDictationNotice() {
  window.clearTimeout(dictationNoticeTimer);
  dictationNotice = null;
}

function showDictationNotice(notice: DictationNotice) {
  window.clearTimeout(dictationNoticeTimer);
  dictationNotice = notice;
  if (doesNoticeStay(notice)) return;
  dictationNoticeTimer = window.setTimeout(() => {
    clearDictationNotice();
    refreshBar();
  }, DICTATION_NOTICE_MS);
}

function showDictationTrouble(trouble: DictationTrouble) {
  if (trouble === 'pack-downloading') {
    void downloadSpeechPack();
    return;
  }
  showDictationNotice(trouble);
}

async function downloadSpeechPack() {
  showDictationNotice('pack-downloading');
  refreshBar();
  const packOutcome = await installSpeechPack();
  if (!isCameraGesturesEnabled()) return;
  showDictationNotice(NOTICE_BY_PACK_OUTCOME[packOutcome]);
  refreshBar();
}

function dropWords() {
  window.clearTimeout(parkedWordsTimer);
  words = null;
}

function discardWords() {
  const discardedRun = dictationRun;
  dictationRun = null;
  dropWords();
  clearDictationNotice();
  discardedRun?.dictation?.discard();
}

function parkWords() {
  finishDictation();
  if (!words) return;
  words.phase = 'parked';
  window.clearTimeout(parkedWordsTimer);
  parkedWordsTimer = window.setTimeout(() => {
    discardWords();
    refreshBar();
  }, PARKED_WORDS_MS);
}

function beginDictation() {
  discardWords();
  const sessionId = getFocusedSessionId();
  if (!sessionId || !findSessionUi(sessionId)) {
    showDictationNotice('no-session-open');
    advance({ kind: 'dictation-ended' });
    return;
  }
  aimAt(sessionId);
  const answeredQuestion = questionOf(waitingPromptOfOpenSession());
  const spokenWords: SpokenWords = { sessionId, text: '', answeredQuestion, phase: 'in-hand' };
  words = spokenWords;
  const run: DictationRun = { dictation: null, isFinishing: false };
  dictationRun = run;
  run.dictation = startDictation(sessionId, answeredQuestion !== null, {
    heard: (transcript) => {
      if (dictationRun !== run) return;
      spokenWords.text = transcript;
      refreshBar();
    },
    ended: (outcome) => {
      if (dictationRun !== run) return;
      dictationRun = null;
      settleDictation(spokenWords, outcome, run.isFinishing);
    },
  });
}

function settleDictation(spokenWords: SpokenWords, { trouble, transcript }: DictationOutcome, wasAskedToFinish: boolean) {
  const wasDictating = gesture.phase === 'dictating';
  if (!transcript) {
    dropWords();
    advance({ kind: wasDictating ? 'dictation-ended' : 'nothing-heard' });
    if (trouble) showDictationTrouble(trouble);
    refreshBar();
    return;
  }
  if (wasDictating) {
    advance({ kind: 'dictation-ended' });
    const isTypingWanted = wasAskedToFinish && !trouble;
    if (isTypingWanted) spokenWords.phase = 'typing';
    if (!isTypingWanted) parkWords();
  }
  if (trouble) showDictationTrouble(trouble);
  if (spokenWords.phase === 'typing') void typeWords(spokenWords);
  refreshBar();
}

function finishDictation() {
  if (!dictationRun || dictationRun.isFinishing) return;
  dictationRun.isFinishing = true;
  dictationRun.dictation?.finish();
}

async function closeAnsweredQuestion({ sessionId, answeredQuestion }: SpokenWords) {
  if (!answeredQuestion || targetSessionId !== sessionId || sessionsCollection.state.byId[sessionId]?.terminalPrompt?.promptId !== answeredQuestion.promptId) return;
  const closing = await answerTerminalPromptAction({ id: sessionId, promptId: answeredQuestion.promptId, answer: { kind: 'close' } });
  if (closing.ok) await waitForQuestionToClose(sessionId);
}

async function typeWords(typedWords: SpokenWords) {
  await closeAnsweredQuestion(typedWords);
  const trouble = targetSessionId === null ? 'no-session-chosen' : await typeIntoPrompt(targetSessionId, typedWords.text, () => words === typedWords);
  if (words !== typedWords) return;
  if (trouble) {
    showDictationNotice(trouble);
    parkWords();
  }
  if (!trouble) dropWords();
  refreshBar();
}

function pickUpWords() {
  window.clearTimeout(parkedWordsTimer);
  clearDictationNotice();
  if (words) words.phase = 'in-hand';
  finishDictation();
  if (words) aimAt(aimInRail(words.sessionId, 0));
}

function openAimed() {
  if (!targetSessionId) return;
  playInterfaceSound('nextSession');
  openAimedSession(targetSessionId);
}

function deliverWords() {
  openAimed();
  if (!words) return;
  words.phase = 'typing';
  if (!dictationRun) void typeWords(words);
}

function answerOpenSession({ promptId, answer }: Extract<GestureEffect, { kind: 'answer-prompt' }>) {
  const sessionId = getFocusedSessionId();
  if (sessionId === null) return;
  clearDictationNotice();
  playInterfaceSound('nextSession');
  void answerTerminalPromptAction({ id: sessionId, promptId, answer });
}

function runEffect(effect: GestureEffect) {
  switch (effect.kind) {
    case 'shortcut':
      runDashboardShortcut(effect.shortcut);
      return;
    case 'answer-prompt':
      answerOpenSession(effect);
      return;
    case 'ask-by-hand':
      aimAt(getFocusedSessionId());
      showDictationNotice('session-asking');
      return;
    case 'aim':
      playInterfaceSound('keyDown');
      aimAt(aimInRail(targetSessionId, effect.step));
      return;
    case 'settle-aim':
      aimAt(aimInRail(targetSessionId, effect.step));
      return;
    case 'start-aiming':
      clearDictationNotice();
      aimAt(aimInRail(getFocusedSessionId(), 0));
      return;
    case 'cancel-aim':
      stopAimingInRail();
      return;
    case 'open-aimed':
      openAimed();
      return;
    case 'start-dictation':
      beginDictation();
      return;
    case 'finish-dictation':
      finishDictation();
      return;
    case 'pick-up-words':
      pickUpWords();
      return;
    case 'deliver-words':
      deliverWords();
      return;
    case 'park-words':
      parkWords();
      return;
    case 'discard-words':
      discardWords();
      return;
  }
}

function areGesturesBlocked() {
  if (isModalOpen() || words?.phase === 'typing') return true;
  return gesture.grip !== null && aimedSessionInRail() !== targetSessionId;
}

function startCamera() {
  const run: CameraRun = { camera: null, framesPerSecond: null };
  cameraRun = run;
  cameraTrouble = null;
  const camera = startHandCamera({
    ready: (stream) => {
      if (cameraRun !== run) return;
      showCameraStream(stream);
      advance({ kind: 'ready' });
    },
    read: (reading) => {
      if (cameraRun !== run) return;
      const isBlocked = areGesturesBlocked();
      advance({ kind: 'frame', reading, isBlocked, hasParkedWords: words?.phase === 'parked', room: roomInRail(targetSessionId), waitingPrompt: waitingPromptOfOpenSession() });
      noteReading(gesture, reading, isBlocked, words?.phase === 'parked');
    },
    trouble: (trouble) => {
      if (cameraRun !== run) return;
      cameraTrouble = trouble;
      advance({ kind: 'trouble' });
    },
  });
  if (cameraRun !== run) {
    camera.stop();
    return;
  }
  run.camera = camera;
}

function syncCamera() {
  if (!isCameraWanted(gesture)) {
    const stoppedRun = cameraRun;
    cameraRun = null;
    stoppedRun?.camera?.stop();
    showCameraStream(null);
    return;
  }
  if (!cameraRun) startCamera();
  const framesPerSecond = framesPerSecondFor(gesture);
  if (!cameraRun?.camera || cameraRun.framesPerSecond === framesPerSecond) return;
  cameraRun.framesPerSecond = framesPerSecond;
  cameraRun.camera.setFramesPerSecond(framesPerSecond);
}

function advance(event: GestureEvent) {
  const step = advanceGesture(gesture, event);
  const hasChangedPhase = step.state.phase !== gesture.phase;
  if (hasChangedPhase && (step.state.phase === 'engaged' || step.state.phase === 'off')) clearDictationNotice();
  const leanedIndex = step.state.wheel?.leanedIndex ?? null;
  if (leanedIndex !== null && leanedIndex !== gesture.wheel?.leanedIndex) playInterfaceSound('keyDown');
  gesture = step.state;
  syncCamera();
  step.effects.forEach(runEffect);
  if (gesture.grip) leanAimInRail(gesture.grip.lean);
  cameraLightState.update(cameraLightStateNow());
  refreshBar();
}

function cameraLightStateNow(): CameraLightState | null {
  if (!isCameraWanted(gesture)) return null;
  return gesture.phase === 'starting' ? 'starting' : 'watching';
}

function lifecycleEventNow(): GestureEvent {
  if (!isCameraGesturesEnabled() || isPhoneLayout()) return { kind: 'switched-off' };
  return { kind: document.hidden ? 'tab-hidden' : 'switched-on' };
}

export function syncGestureControl(): void {
  if (!hasMounted) {
    hasMounted = true;
    mountGestureBar(barView.read, () => { void downloadSpeechPack(); });
    mountAnswerWheel(wheelView.read);
    mountCameraLight(cameraLightState.read);
    mountCameraView();
    document.addEventListener('visibilitychange', syncGestureControl);
  }
  const lifecycleEvent = lifecycleEventNow();
  if (lifecycleEvent.kind === 'switched-off') closeCameraView();
  advance(lifecycleEvent);
}
