import { clock } from '#shared/clock.ts';
import type { Terminal } from '@xterm/xterm';
import type { SessionUi } from './card-registry.ts';
import { isPhoneLayout } from '../form-factor.ts';
import { SHELL_AGENT_ID } from './agent-core.ts';
import { bytesForBackwardDeletion, bytesForSoftKeyboardEdit, isImeProcessingKeydown, isPlainTypedKey, isTypedInputType } from './ime-core.ts';
import { uploadFilesToSession } from '../session-upload.ts';
import { getTerminalDraft, setTerminalDraft } from '../ui-prefs.ts';
import { decideInputBufferMode } from './input-buffer-core.ts';
import type { InputBufferSnapshot } from './input-buffer-core.ts';
import {
  acknowledgeTerminalInput,
  clearTerminalInputQueue,
  createTerminalInputQueue,
  enqueueTerminalInput,
  renderHeldInputPreview,
  resetInFlightEntries,
  takeUnsentEntries,
} from './terminal-input-core.ts';
import { clearTerminalNotice, showTerminalNotice } from './terminal-notices.ts';

const INPUT_QUEUE_MAX = 1024;

const MAX_TERMINAL_INPUT_CHUNK_CHARS = 16384;

const INPUT_ACK_TIMEOUT_MS = 2500;

const HELD_BAR_DELAY_MS = 400;

const TERMINAL_DRAFT_SAVE_DELAY_MS = 250;

const UNSENT_WORD_RESTORE_WINDOW_MS = 60_000;

const DROPPED_KEYS_TEXT = 'The terminal is still reconnecting and its key buffer is full, so new keys are dropped.';

let isInputHeldForWakeCheck = false;

const ackTimerBySessionUi = new WeakMap<SessionUi, ReturnType<typeof setTimeout>>();
const heldBarTimerBySessionUi = new WeakMap<SessionUi, ReturnType<typeof setTimeout>>();
const draftSaveTimerBySessionUi = new WeakMap<SessionUi, ReturnType<typeof setTimeout>>();
const sessionIdBySessionUi = new WeakMap<SessionUi, string>();
const recoveredDraftBySessionUi = new WeakMap<SessionUi, string>();
const holdingVisibleSessionUis = new WeakSet<SessionUi>();
const bufferListenersBySessionUi = new WeakMap<SessionUi, Set<(snapshot: InputBufferSnapshot) => void>>();
const dirtyDraftSessionUis = new Set<SessionUi>();

function cancelInputAckTimer(ui: SessionUi): void {
  const timerId = ackTimerBySessionUi.get(ui);
  if (timerId === undefined) return;
  clearTimeout(timerId);
  ackTimerBySessionUi.delete(ui);
}

function cancelHeldBarTimer(ui: SessionUi): void {
  const timerId = heldBarTimerBySessionUi.get(ui);
  if (timerId === undefined) return;
  clearTimeout(timerId);
  heldBarTimerBySessionUi.delete(ui);
}

function cancelDraftSaveTimer(ui: SessionUi): void {
  const timerId = draftSaveTimerBySessionUi.get(ui);
  if (timerId === undefined) return;
  clearTimeout(timerId);
  draftSaveTimerBySessionUi.delete(ui);
}

function combinedDraftTextOf(ui: SessionUi): string {
  const pendingPreview = ui._inputQueue?.entries.length ? renderHeldInputPreview(ui._inputQueue.entries) : '';
  const recovered = recoveredDraftBySessionUi.get(ui) ?? '';
  if (recovered !== '' && pendingPreview !== '') return `${recovered}\n${pendingPreview}`;
  return pendingPreview !== '' ? pendingPreview : recovered;
}

function persistTerminalDraftNow(ui: SessionUi): void {
  cancelDraftSaveTimer(ui);
  dirtyDraftSessionUis.delete(ui);
  const sessionId = sessionIdBySessionUi.get(ui);
  if (!sessionId) return;
  setTerminalDraft(sessionId, combinedDraftTextOf(ui));
}

function scheduleTerminalDraftPersist(ui: SessionUi, isImmediate: boolean): void {
  dirtyDraftSessionUis.add(ui);
  if (isImmediate) {
    persistTerminalDraftNow(ui);
    return;
  }
  cancelDraftSaveTimer(ui);
  draftSaveTimerBySessionUi.set(ui, setTimeout(() => {
    draftSaveTimerBySessionUi.delete(ui);
    persistTerminalDraftNow(ui);
  }, TERMINAL_DRAFT_SAVE_DELAY_MS));
}

function flushAllPendingTerminalDrafts(): void {
  for (const ui of [...dirtyDraftSessionUis]) persistTerminalDraftNow(ui);
}

function cleanupTerminalInput(ui: SessionUi): void {
  cancelInputAckTimer(ui);
  cancelHeldBarTimer(ui);
  cancelDraftSaveTimer(ui);
  holdingVisibleSessionUis.delete(ui);
  dirtyDraftSessionUis.delete(ui);
}

function readTerminalInputBufferState(ui: SessionUi): InputBufferSnapshot {
  const entries = ui._inputQueue?.entries ?? [];
  const recoveredText = recoveredDraftBySessionUi.get(ui) ?? '';
  const mode = decideInputBufferMode({
    hasPendingEntries: entries.length > 0,
    isHoldingVisible: holdingVisibleSessionUis.has(ui),
    recoveredText,
  });
  if (mode === 'holding') return { mode, previewText: renderHeldInputPreview(entries) };
  if (mode === 'recovered') return { mode, previewText: recoveredText };
  return { mode: 'hidden', previewText: '' };
}

function notifyTerminalInputBuffer(ui: SessionUi): void {
  const listeners = bufferListenersBySessionUi.get(ui);
  if (!listeners?.size) return;
  const snapshot = readTerminalInputBufferState(ui);
  for (const listener of listeners) listener(snapshot);
}

function onTerminalInputBufferChange(ui: SessionUi, listener: (snapshot: InputBufferSnapshot) => void): () => void {
  let listeners = bufferListenersBySessionUi.get(ui);
  if (!listeners) {
    listeners = new Set();
    bufferListenersBySessionUi.set(ui, listeners);
  }
  listeners.add(listener);
  listener(readTerminalInputBufferState(ui));
  return () => {
    listeners.delete(listener);
  };
}

function revealHoldingBuffer(ui: SessionUi): void {
  cancelHeldBarTimer(ui);
  holdingVisibleSessionUis.add(ui);
  notifyTerminalInputBuffer(ui);
}

function scheduleHoldingBufferReveal(ui: SessionUi): void {
  if (holdingVisibleSessionUis.has(ui) || heldBarTimerBySessionUi.has(ui)) return;
  heldBarTimerBySessionUi.set(ui, setTimeout(() => {
    heldBarTimerBySessionUi.delete(ui);
    if (!ui._inputQueue?.entries.length) return;
    revealHoldingBuffer(ui);
  }, HELD_BAR_DELAY_MS));
}

function scheduleInputAckTimer(ui: SessionUi): void {
  if (ackTimerBySessionUi.has(ui)) return;
  ackTimerBySessionUi.set(ui, setTimeout(() => {
    ackTimerBySessionUi.delete(ui);
    const queue = ui._inputQueue;
    if (!queue?.entries.length) return;
    if (ui.dataWs?.readyState !== WebSocket.OPEN) return;
    revealHoldingBuffer(ui);
    persistTerminalDraftNow(ui);
    ui._reconnectDataWs?.();
  }, INPUT_ACK_TIMEOUT_MS));
}

function createInputClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `client-${Math.random().toString(36).slice(2)}-${clock.nowMs().toString(36)}`;
}

function initTerminalInputQueue(ui: SessionUi, sessionId: string): void {
  cancelInputAckTimer(ui);
  cancelHeldBarTimer(ui);
  cancelDraftSaveTimer(ui);
  holdingVisibleSessionUis.delete(ui);
  sessionIdBySessionUi.set(ui, sessionId);
  dirtyDraftSessionUis.delete(ui);
  ui._inputQueue = createTerminalInputQueue(createInputClientId());
  const savedDraft = getTerminalDraft(sessionId);
  if (savedDraft !== '') recoveredDraftBySessionUi.set(ui, savedDraft);
  notifyTerminalInputBuffer(ui);
}

function resetTerminalInputInFlight(ui: SessionUi): void {
  cancelInputAckTimer(ui);
  if (!ui._inputQueue) return;
  resetInFlightEntries(ui._inputQueue);
  if (ui._inputQueue.entries.length > 0) {
    revealHoldingBuffer(ui);
    persistTerminalDraftNow(ui);
  }
}

function handleTerminalInputAck(ui: SessionUi, ackSeq: number): void {
  const queue = ui._inputQueue;
  if (!queue) return;
  acknowledgeTerminalInput(queue, ackSeq);
  cancelInputAckTimer(ui);
  if (queue.entries.length === 0) {
    cancelHeldBarTimer(ui);
    holdingVisibleSessionUis.delete(ui);
    clearTerminalNotice(ui, 'keys');
    persistTerminalDraftNow(ui);
    notifyTerminalInputBuffer(ui);
    return;
  }
  persistTerminalDraftNow(ui);
  notifyTerminalInputBuffer(ui);
  if (ui.dataWs?.readyState === WebSocket.OPEN && !isInputHeldForWakeCheck) scheduleInputAckTimer(ui);
}

function discardTerminalInputBuffer(ui: SessionUi): void {
  cancelInputAckTimer(ui);
  cancelHeldBarTimer(ui);
  holdingVisibleSessionUis.delete(ui);
  recoveredDraftBySessionUi.delete(ui);
  if (ui._inputQueue) clearTerminalInputQueue(ui._inputQueue);
  ui._resetSoftKeyboardBuffer?.();
  clearTerminalNotice(ui, 'keys');
  persistTerminalDraftNow(ui);
  notifyTerminalInputBuffer(ui);
}

function splitTerminalInputChunks(text: string): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += MAX_TERMINAL_INPUT_CHUNK_CHARS) {
    chunks.push(text.slice(offset, offset + MAX_TERMINAL_INPUT_CHUNK_CHARS));
  }
  return chunks;
}

function sendRecoveredTerminalDraft(ui: SessionUi): void {
  const recovered = recoveredDraftBySessionUi.get(ui);
  const queue = ui._inputQueue;
  if (!recovered || !queue) return;
  const chunks = splitTerminalInputChunks(recovered.replace(/\n/g, '\r'));
  if (queue.entries.length + chunks.length > INPUT_QUEUE_MAX) {
    showTerminalNotice(ui, 'keys', 'error', DROPPED_KEYS_TEXT);
    return;
  }
  recoveredDraftBySessionUi.delete(ui);
  for (const chunk of chunks) sendTerminalInput(ui, chunk);
  persistTerminalDraftNow(ui);
  notifyTerminalInputBuffer(ui);
}

function sendQueuedInput(ui: SessionUi) {
  const queue = ui._inputQueue;
  const ws = ui.dataWs;
  const socketId = ui._dataWsId;
  if (isInputHeldForWakeCheck || !queue?.entries.length || ws?.readyState !== WebSocket.OPEN || socketId === undefined) return;
  const unsent = takeUnsentEntries(queue, socketId);
  for (const entry of unsent) {
    ws.send(JSON.stringify({ type: 'input', data: entry.bytes, clientId: queue.clientId, seq: entry.seq }));
  }
  scheduleInputAckTimer(ui);
}

function sendTerminalInput(ui: SessionUi | null | undefined, inputBytes: string | null | undefined) {
  if (!ui || inputBytes == null || inputBytes === '') return false;
  const queue = ui._inputQueue;
  if (!queue) return false;
  const queued = enqueueTerminalInput(queue, inputBytes, INPUT_QUEUE_MAX);
  if (!queued.accepted) {
    showTerminalNotice(ui, 'keys', 'error', DROPPED_KEYS_TEXT);
    return false;
  }
  const isSocketLive = !isInputHeldForWakeCheck && ui.dataWs?.readyState === WebSocket.OPEN;
  if (isSocketLive) {
    sendQueuedInput(ui);
    scheduleHoldingBufferReveal(ui);
    scheduleTerminalDraftPersist(ui, false);
    if (holdingVisibleSessionUis.has(ui)) notifyTerminalInputBuffer(ui);
    return true;
  }
  revealHoldingBuffer(ui);
  scheduleTerminalDraftPersist(ui, true);
  return true;
}

function wireSoftKeyboardInput(termWrap: HTMLElement, term: Terminal, ui: SessionUi) {
  const textarea = term.textarea;
  if (!textarea) return;

  let alreadySentText = '';
  let unsentWordToRestoreOnFocus = '';
  let unsentWordKeptAtMs = 0;

  const resyncBaseline = () => { alreadySentText = textarea.value; };

  const resetSoftKeyboardBuffer = () => {
    alreadySentText = '';
    unsentWordToRestoreOnFocus = '';
    if (!isPhoneLayout()) return;
    if (textarea.value === '') return;
    textarea.value = '';
  };
  ui._resetSoftKeyboardBuffer = resetSoftKeyboardBuffer;

  const restoreUnsentWord = () => {
    if (!isPhoneLayout()) return;
    const unsentWord = unsentWordToRestoreOnFocus;
    unsentWordToRestoreOnFocus = '';
    if (unsentWord === '') return;
    if (performance.now() - unsentWordKeptAtMs > UNSENT_WORD_RESTORE_WINDOW_MS) return;
    textarea.value = unsentWord;
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    resyncBaseline();
  };

  const keepUnsentWordForFocus = () => {
    const unsentWord = alreadySentText.slice(alreadySentText.lastIndexOf(' ') + 1);
    resetSoftKeyboardBuffer();
    unsentWordToRestoreOnFocus = unsentWord;
    unsentWordKeptAtMs = performance.now();
  };

  textarea.addEventListener('focus', () => {
    syncPhoneKeyboardHints(textarea, ui);
    restoreUnsentWord();
  });

  const sendTypedText = () => {
    const bytes = bytesForSoftKeyboardEdit(alreadySentText, textarea.value);
    alreadySentText = textarea.value;
    if (bytes === '') return false;
    sendTerminalInput(ui, bytes);
    term.scrollToBottom();
    return true;
  };

  const listenBeforeXterm = <EventName extends keyof HTMLElementEventMap>(
    type: EventName,
    handler: (event: HTMLElementEventMap[EventName]) => void,
  ) => {
    termWrap.addEventListener(type, (event) => {
      if (!isPhoneLayout()) {
        resyncBaseline();
        return;
      }
      handler(event);
    }, true);
  };

  const isBackspaceWithinTypedText = (event: KeyboardEvent) => {
    if (event.key !== 'Backspace' || event.ctrlKey || event.altKey || event.metaKey) return false;
    return textarea.selectionEnd > 0;
  };

  listenBeforeXterm('keydown', (event) => {
    if (isImeProcessingKeydown(event) || isPlainTypedKey(event) || isBackspaceWithinTypedText(event)) {
      event.stopPropagation();
      return;
    }
    sendTypedText();
    queueMicrotask(resetSoftKeyboardBuffer);
  });

  listenBeforeXterm('keypress', (event) => {
    if (!isPlainTypedKey(event)) return;
    event.stopPropagation();
  });

  listenBeforeXterm('focusout', keepUnsentWordForFocus);

  listenBeforeXterm('compositionstart', (event) => {
    event.stopPropagation();
  });

  listenBeforeXterm('compositionupdate', (event) => {
    event.stopPropagation();
  });

  listenBeforeXterm('compositionend', (event) => {
    event.stopPropagation();
    setTimeout(sendTypedText, 0);
  });

  listenBeforeXterm('input', (event) => {
    if (!isTypedInputType(event.inputType)) {
      queueMicrotask(resetSoftKeyboardBuffer);
      return;
    }
    event.stopPropagation();
    if (sendTypedText()) return;
    const deletion = bytesForBackwardDeletion(event.inputType);
    if (deletion === '') return;
    sendTerminalInput(ui, deletion);
    term.scrollToBottom();
  });
}

function syncPhoneKeyboardHints(textarea: HTMLTextAreaElement, ui: SessionUi) {
  if (!isPhoneLayout()) {
    textarea.removeAttribute('enterkeyhint');
    textarea.setAttribute('autocorrect', 'off');
    textarea.setAttribute('autocapitalize', 'off');
    textarea.spellcheck = false;
    return;
  }
  textarea.setAttribute('enterkeyhint', 'send');
  textarea.setAttribute('autocorrect', 'on');
  textarea.setAttribute('autocapitalize', ui.agent === SHELL_AGENT_ID ? 'off' : 'sentences');
  textarea.spellcheck = true;
}

function carriesFiles(transfer: DataTransfer | null): transfer is DataTransfer {
  return !!transfer && Array.from(transfer.types).includes('Files');
}

function wireFileTransfer(termWrap: HTMLElement, sessionId: string, signal: AbortSignal) {
  termWrap.addEventListener('paste', (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard || clipboard.files.length === 0) return;
    if (clipboard.getData('text/plain') !== '') return;
    event.preventDefault();
    event.stopPropagation();
    void uploadFilesToSession(sessionId, Array.from(clipboard.files));
  }, { capture: true, signal });

  termWrap.addEventListener('dragover', (event) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    termWrap.dataset.dropTarget = 'true';
  }, { signal });

  termWrap.addEventListener('dragleave', (event) => {
    if (event.relatedTarget instanceof Node && termWrap.contains(event.relatedTarget)) return;
    delete termWrap.dataset.dropTarget;
  }, { signal });

  termWrap.addEventListener('drop', (event) => {
    delete termWrap.dataset.dropTarget;
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    void uploadFilesToSession(sessionId, Array.from(event.dataTransfer.files));
  }, { capture: true, signal });
}

function setInputHeldForWakeCheck(next: boolean): void {
  isInputHeldForWakeCheck = next;
}

export {
  cleanupTerminalInput,
  discardTerminalInputBuffer,
  flushAllPendingTerminalDrafts,
  handleTerminalInputAck,
  initTerminalInputQueue,
  isInputHeldForWakeCheck,
  onTerminalInputBufferChange,
  resetTerminalInputInFlight,
  sendQueuedInput,
  sendRecoveredTerminalDraft,
  sendTerminalInput,
  setInputHeldForWakeCheck,
  wireFileTransfer,
  wireSoftKeyboardInput,
};
