import { runDashboardShortcut } from '../boot/shortcuts-dispatch.ts';
import { getFocusedSessionId } from '../focus-view/focus-view.ts';
import { isPhoneLayout } from '../form-factor.ts';
import { findSessionUi, sessionName } from '../session-card/card-registry.ts';
import { isModalOpen } from '../session-card/modal.ts';
import { isCameraGesturesEnabled } from '../ui-prefs.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { mountGestureBar } from './GestureBar.tsx';
import { startDictation } from './dictation.ts';
import { gestureBarViewOf } from './gesture-bar-core.ts';
import type { DictationNotice, GestureBarView } from './gesture-bar-core.ts';
import { advanceGesture, framesPerSecondFor, GESTURES_OFF, isCameraWanted } from './gesture-core.ts';
import type { GestureEffect, GestureEvent } from './gesture-core.ts';
import type { CameraTrouble, Dictation, HandCamera } from './gesture-types.ts';
import { startHandCamera } from './hand-camera.ts';

const DICTATION_NOTICE_MS = 8000;

interface CameraRun {
  camera: HandCamera | null;
  framesPerSecond: number | null;
}

interface DictationRun {
  dictation: Dictation | null;
  isFinishing: boolean;
}

const barView = createSyncedSignal<GestureBarView | null>(null);
let gesture = GESTURES_OFF;
let cameraRun: CameraRun | null = null;
let dictationRun: DictationRun | null = null;
let cameraTrouble: CameraTrouble | null = null;
let dictationNotice: DictationNotice | null = null;
let dictationNoticeTimer: number | undefined;
let dictatedSessionName = '';
let transcript = '';
let hasMounted = false;

function refreshBar() {
  const nextView = gestureBarViewOf({ gesture, isBlocked: isModalOpen(), sessionName: dictatedSessionName, transcript, cameraTrouble, dictationNotice });
  if (JSON.stringify(nextView) !== JSON.stringify(barView.peek())) barView.update(nextView);
}

function clearDictationNotice() {
  window.clearTimeout(dictationNoticeTimer);
  dictationNotice = null;
  transcript = '';
}

function showDictationNotice(notice: DictationNotice) {
  window.clearTimeout(dictationNoticeTimer);
  dictationNotice = notice;
  dictationNoticeTimer = window.setTimeout(() => {
    clearDictationNotice();
    refreshBar();
  }, DICTATION_NOTICE_MS);
}

function beginDictation() {
  clearDictationNotice();
  const sessionId = getFocusedSessionId();
  const sessionUi = findSessionUi(sessionId);
  if (!sessionId || !sessionUi) {
    showDictationNotice('no-session-open');
    advance({ kind: 'dictation-ended' });
    return;
  }
  dictatedSessionName = sessionName(sessionUi);
  const run: DictationRun = { dictation: null, isFinishing: false };
  dictationRun = run;
  run.dictation = startDictation(sessionId, {
    heard: (heardTranscript) => {
      if (dictationRun !== run) return;
      transcript = heardTranscript;
      refreshBar();
    },
    ended: (trouble) => {
      if (dictationRun !== run) return;
      dictationRun = null;
      if (trouble) showDictationNotice(trouble);
      if (!trouble) clearDictationNotice();
      advance({ kind: 'dictation-ended' });
    },
  });
}

function finishDictation() {
  if (!dictationRun || dictationRun.isFinishing) return;
  dictationRun.isFinishing = true;
  dictationRun.dictation?.finish();
}

function discardDictation() {
  const discardedRun = dictationRun;
  dictationRun = null;
  clearDictationNotice();
  discardedRun?.dictation?.discard();
}

function runEffect(effect: GestureEffect) {
  switch (effect.kind) {
    case 'shortcut':
      runDashboardShortcut(effect.shortcut);
      return;
    case 'start-dictation':
      beginDictation();
      return;
    case 'finish-dictation':
      finishDictation();
      return;
    case 'discard-dictation':
      discardDictation();
      return;
  }
}

function startCamera() {
  const run: CameraRun = { camera: null, framesPerSecond: null };
  cameraRun = run;
  cameraTrouble = null;
  const camera = startHandCamera({
    ready: () => {
      if (cameraRun === run) advance({ kind: 'ready' });
    },
    read: (reading) => {
      if (cameraRun === run) advance({ kind: 'frame', reading, isBlocked: isModalOpen() });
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
  gesture = step.state;
  syncCamera();
  step.effects.forEach(runEffect);
  refreshBar();
}

function lifecycleEventNow(): GestureEvent {
  if (!isCameraGesturesEnabled() || isPhoneLayout()) return { kind: 'switched-off' };
  return { kind: document.hidden ? 'tab-hidden' : 'switched-on' };
}

export function syncGestureControl(): void {
  if (!hasMounted) {
    hasMounted = true;
    mountGestureBar(barView.read);
    document.addEventListener('visibilitychange', syncGestureControl);
  }
  advance(lifecycleEventNow());
}
