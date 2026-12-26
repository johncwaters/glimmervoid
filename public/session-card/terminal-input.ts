import { clock } from '#shared/clock.ts';
import type { Terminal } from '@xterm/xterm';
import type { SessionUi } from './card-registry.ts';
import { usesSoftKeyboard } from '../form-factor.ts';
import { SHELL_AGENT_ID } from './agent-core.ts';
import { bytesForBackwardDeletion, bytesForSoftKeyboardEdit, isImeProcessingKeydown, isPlainTypedKey, isTypedInputType } from './ime-core.ts';
import { renderScheduler } from '../render-scheduler.ts';
import { uploadFilesToSession } from '../session-upload.ts';
import { getTerminalDraft, setTerminalDraft } from '../ui-prefs.ts';
import {
  acknowledgeTerminalInput,
  createTerminalInputQueue,
  enqueueTerminalInput,
  localEchoSequenceFor,
  prepareRestoredDraftInput,
  renderHeldInputPreview,
  resetInFlightEntries,
  takeUnsentEntries,
} from './terminal-input-core.ts';
import { clearTerminalNotice, showTerminalNotice } from './terminal-notices.ts';

const INPUT_QUEUE_MAX = 1024;

const MAX_TERMINAL_INPUT_CHUNK_CHARS = 16384;

const INPUT_ACK_TIMEOUT_MS = 2500;

const TERMINAL_DRAFT_SAVE_DELAY_MS = 250;

const UNSENT_WORD_RESTORE_WINDOW_MS = 60_000;

const HELD_KEYS_TEXT = 'Keys you type now are held and sent once the terminal reconnects.';

const DROPPED_KEYS_TEXT = 'The terminal is still reconnecting and its key buffer is full, so new keys are dropped.';

let isInputHeldForWakeCheck = false;

const ackTimerBySessionUi = new WeakMap<SessionUi, ReturnType<typeof setTimeout>>();
const draftSaveTimerBySessionUi = new WeakMap<SessionUi, ReturnType<typeof setTimeout>>();
const sessionIdBySessionUi = new WeakMap<SessionUi, string>();
const recoveredDraftBySessionUi = new WeakMap<SessionUi, string>();
const dirtyDraftSessionUis = new Set<SessionUi>();

function cancelInputAckTimer(ui: SessionUi): void {
  const timerId = ackTimerBySessionUi.get(ui);
  if (timerId === undefined) return;
  clearTimeout(timerId);
  ackTimerBySessionUi.delete(ui);
}

function cancelDraftSaveTimer(ui: SessionUi): void {
  const timerId = draftSaveTimerBySessionUi.get(ui);
  if (timerId === undefined) return;
  clearTimeout(timerId);
  draftSaveTimerBySessionUi.delete(ui);
}

function setHasHeldInput(ui: SessionUi, isHeld: boolean): void {
  if (isHeld) {
    ui.card.dataset.hasHeldInput = 'true';
    return;
  }
  delete ui.card.dataset.hasHeldInput;
}

function echoLocallyIfOffline(ui: SessionUi, inputBytes: string): void {
  if (ui.dataWs?.readyState === WebSocket.OPEN) return;
  const sessionId = sessionIdBySessionUi.get(ui);
  if (!sessionId || !ui.term) return;
  const sequence = localEchoSequenceFor(inputBytes);
  if (sequence === '') return;
  if (renderScheduler.has(sessionId)) {
    renderScheduler.enqueue(sessionId, sequence);
    return;
  }
  ui.term.write(sequence);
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
  setTerminalDraft(sessionId, ui.server, combinedDraftTextOf(ui));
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
  cancelDraftSaveTimer(ui);
  setHasHeldInput(ui, false);
  dirtyDraftSessionUis.delete(ui);
}

function scheduleInputAckTimer(ui: SessionUi): void {
  if (ackTimerBySessionUi.has(ui)) return;
  ackTimerBySessionUi.set(ui, setTimeout(() => {
    ackTimerBySessionUi.delete(ui);
    const queue = ui._inputQueue;
    if (!queue?.entries.length) return;
    if (ui.dataWs?.readyState !== WebSocket.OPEN) return;
    setHasHeldInput(ui, true);
    showTerminalNotice(ui, 'keys', 'busy', HELD_KEYS_TEXT);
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
  cancelDraftSaveTimer(ui);
  setHasHeldInput(ui, false);
  sessionIdBySessionUi.set(ui, sessionId);
  dirtyDraftSessionUis.delete(ui);
  ui._inputQueue = createTerminalInputQueue(createInputClientId());
  const savedDraft = getTerminalDraft(sessionId, ui.server);
  if (savedDraft !== '') recoveredDraftBySessionUi.set(ui, savedDraft);
}

function resetTerminalInputInFlight(ui: SessionUi): void {
  cancelInputAckTimer(ui);
  if (!ui._inputQueue) return;
  resetInFlightEntries(ui._inputQueue);
  if (ui._inputQueue.entries.length > 0) {
    setHasHeldInput(ui, true);
    showTerminalNotice(ui, 'keys', 'busy', HELD_KEYS_TEXT);
    persistTerminalDraftNow(ui);
  }
}

function handleTerminalInputAck(ui: SessionUi, ackSeq: number): void {
  const queue = ui._inputQueue;
  if (!queue) return;
  acknowledgeTerminalInput(queue, ackSeq);
  cancelInputAckTimer(ui);
  if (queue.entries.length === 0) {
    setHasHeldInput(ui, false);
    clearTerminalNotice(ui, 'keys');
    persistTerminalDraftNow(ui);
    return;
  }
  persistTerminalDraftNow(ui);
  if (ui.dataWs?.readyState === WebSocket.OPEN && !isInputHeldForWakeCheck) scheduleInputAckTimer(ui);
}

function splitTerminalInputChunks(text: string): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += MAX_TERMINAL_INPUT_CHUNK_CHARS) {
    chunks.push(text.slice(offset, offset + MAX_TERMINAL_INPUT_CHUNK_CHARS));
  }
  return chunks;
}

function enqueueRecoveredDraftIfAny(ui: SessionUi): void {
  const recovered = recoveredDraftBySessionUi.get(ui);
  const queue = ui._inputQueue;
  if (!recovered || !queue) return;
  const restored = prepareRestoredDraftInput(recovered);
  if (restored === '') {
    recoveredDraftBySessionUi.delete(ui);
    persistTerminalDraftNow(ui);
    return;
  }
  const chunks = splitTerminalInputChunks(restored);
  if (queue.entries.length + chunks.length > INPUT_QUEUE_MAX) return;
  recoveredDraftBySessionUi.delete(ui);
  for (const chunk of chunks) enqueueTerminalInput(queue, chunk, INPUT_QUEUE_MAX);
  persistTerminalDraftNow(ui);
}

function sendQueuedInput(ui: SessionUi) {
  const queue = ui._inputQueue;
  const ws = ui.dataWs;
  const socketId = ui._dataWsId;
  if (isInputHeldForWakeCheck || !queue || ws?.readyState !== WebSocket.OPEN || socketId === undefined) return;
  enqueueRecoveredDraftIfAny(ui);
  if (!queue.entries.length) return;
  const unsent = takeUnsentEntries(queue, socketId);
  for (const entry of unsent) {
    ws.send(JSON.stringify({ type: 'input', data: entry.bytes, clientId: queue.clientId, seq: entry.seq }));
  }
  scheduleInputAckTimer(ui);
}

function scrollOverflowingContainerToBottom(termWrap: HTMLElement | undefined) {
  if (!termWrap) return;
  if (termWrap.scrollHeight > termWrap.clientHeight) termWrap.scrollTop = termWrap.scrollHeight;
}

function sendTerminalInput(ui: SessionUi | null | undefined, inputBytes: string | null | undefined) {
  if (!ui || inputBytes == null || inputBytes === '') return false;
  const queue = ui._inputQueue;
  if (!queue) return false;
  enqueueRecoveredDraftIfAny(ui);
  const queued = enqueueTerminalInput(queue, inputBytes, INPUT_QUEUE_MAX);
  if (!queued.accepted) {
    showTerminalNotice(ui, 'keys', 'error', DROPPED_KEYS_TEXT);
    return false;
  }
  scrollOverflowingContainerToBottom(ui.termWrap);
  const isSocketLive = !isInputHeldForWakeCheck && ui.dataWs?.readyState === WebSocket.OPEN;
  if (isSocketLive) {
    sendQueuedInput(ui);
    scheduleTerminalDraftPersist(ui, false);
    return true;
  }
  if (ui.dataWs?.readyState !== WebSocket.OPEN) {
    setHasHeldInput(ui, true);
    showTerminalNotice(ui, 'keys', 'busy', HELD_KEYS_TEXT);
    echoLocallyIfOffline(ui, inputBytes);
  }
  scheduleTerminalDraftPersist(ui, true);
  return true;
}

function scrollTerminalToBottom(termWrap: HTMLElement, term: Terminal) {
  term.scrollToBottom();
  scrollOverflowingContainerToBottom(termWrap);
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
    if (!usesSoftKeyboard()) return;
    if (textarea.value === '') return;
    textarea.value = '';
  };
  ui._resetSoftKeyboardBuffer = resetSoftKeyboardBuffer;

  const restoreUnsentWord = () => {
    if (!usesSoftKeyboard()) return;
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
    syncSoftKeyboardHints(textarea, ui);
    restoreUnsentWord();
  });

  const sendTypedText = () => {
    const bytes = bytesForSoftKeyboardEdit(alreadySentText, textarea.value);
    alreadySentText = textarea.value;
    if (bytes === '') return false;
    sendTerminalInput(ui, bytes);
    scrollTerminalToBottom(termWrap, term);
    return true;
  };

  const listenBeforeXterm = <EventName extends keyof HTMLElementEventMap>(
    type: EventName,
    handler: (event: HTMLElementEventMap[EventName]) => void,
  ) => {
    termWrap.addEventListener(type, (event) => {
      if (!usesSoftKeyboard()) {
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
    scrollTerminalToBottom(termWrap, term);
  });
}

function syncSoftKeyboardHints(textarea: HTMLTextAreaElement, ui: SessionUi) {
  if (!usesSoftKeyboard()) {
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
  flushAllPendingTerminalDrafts,
  handleTerminalInputAck,
  initTerminalInputQueue,
  isInputHeldForWakeCheck,
  resetTerminalInputInFlight,
  sendQueuedInput,
  sendTerminalInput,
  setInputHeldForWakeCheck,
  wireFileTransfer,
  wireSoftKeyboardInput,
};
