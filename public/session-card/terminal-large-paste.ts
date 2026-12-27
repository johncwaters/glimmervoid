import type { SessionUi } from './card-registry.ts';
import { uploadLargePasteFile } from '../session-upload.ts';
import { LARGE_PASTE_FILENAME, LARGE_PASTE_MIME_TYPE, formatLargePasteNotice } from './terminal-input-core.ts';
import { clearTerminalNotice, showTerminalNotice } from './terminal-notices.ts';

interface QueuedLargePaste {
  sessionId: string;
  file: File;
  onBatchFinished: (ui: SessionUi, hasFailure: boolean) => void;
}

interface LargePasteRunner {
  queue: QueuedLargePaste[];
  abortController: AbortController;
  failedError: string | null;
  lastUploadedBytes: number;
  lastCallback: (ui: SessionUi, hasFailure: boolean) => void;
}

const runnerBySessionUi = new WeakMap<SessionUi, LargePasteRunner>();

export function hasInFlightLargePaste(ui: SessionUi): boolean {
  return runnerBySessionUi.has(ui);
}

export function clearInFlightLargePastes(ui: SessionUi): void {
  const runner = runnerBySessionUi.get(ui);
  if (!runner) return;
  runnerBySessionUi.delete(ui);
  runner.queue.length = 0;
  runner.abortController.abort();
  clearTerminalNotice(ui, 'clipboard');
}

export function cancelInFlightLargePastes(ui: SessionUi): boolean {
  if (!runnerBySessionUi.has(ui)) return false;
  clearInFlightLargePastes(ui);
  return true;
}

function combinedAbortSignal(ui: SessionUi, runner: LargePasteRunner): AbortSignal {
  return AbortSignal.any([ui.abortController.signal, runner.abortController.signal]);
}

function finishRunner(ui: SessionUi, runner: LargePasteRunner): void {
  if (runnerBySessionUi.get(ui) !== runner) return;
  runnerBySessionUi.delete(ui);
  if (ui.abortController.signal.aborted) return;
  if (runner.failedError !== null) {
    showTerminalNotice(ui, 'clipboard', 'error', runner.failedError);
    runner.lastCallback(ui, true);
    return;
  }
  showTerminalNotice(ui, 'clipboard', 'ok', formatLargePasteNotice(runner.lastUploadedBytes));
  runner.lastCallback(ui, false);
}

async function drainQueuedPastes(ui: SessionUi, runner: LargePasteRunner): Promise<void> {
  const signal = combinedAbortSignal(ui, runner);
  while (runner.queue.length > 0) {
    if (runnerBySessionUi.get(ui) !== runner || signal.aborted) return;
    const nextItem = runner.queue.shift();
    if (!nextItem) break;
    runner.lastCallback = nextItem.onBatchFinished;
    try {
      const uploadOutcome = await uploadLargePasteFile(nextItem.sessionId, nextItem.file, signal);
      if (runnerBySessionUi.get(ui) !== runner || signal.aborted) return;
      if (uploadOutcome.ok) runner.lastUploadedBytes = nextItem.file.size;
      if (!uploadOutcome.ok) runner.failedError = uploadOutcome.error;
    } catch (error: unknown) {
      console.error('[paste:upload]', error);
      if (runnerBySessionUi.get(ui) !== runner || signal.aborted) return;
      runner.failedError = 'The pasted text was not uploaded. Paste again.';
    }
  }
  finishRunner(ui, runner);
}

export function startLargePasteUpload({
  ui,
  sessionId,
  text,
  onBatchFinished,
}: {
  ui: SessionUi | undefined;
  sessionId: string;
  text: string;
  onBatchFinished: (ui: SessionUi, hasFailure: boolean) => void;
}): void {
  const file = new File([text], LARGE_PASTE_FILENAME, { type: LARGE_PASTE_MIME_TYPE });
  if (!ui) {
    uploadLargePasteFile(sessionId, file).catch((error: unknown) => console.error('[paste:upload]', error));
    return;
  }
  showTerminalNotice(ui, 'clipboard', 'busy', 'Saving large paste to a file...');
  const existingRunner = runnerBySessionUi.get(ui);
  if (existingRunner) {
    existingRunner.queue.push({ sessionId, file, onBatchFinished });
    return;
  }
  const runner: LargePasteRunner = {
    queue: [{ sessionId, file, onBatchFinished }],
    abortController: new AbortController(),
    failedError: null,
    lastUploadedBytes: 0,
    lastCallback: onBatchFinished,
  };
  runnerBySessionUi.set(ui, runner);
  drainQueuedPastes(ui, runner).catch((error: unknown) => console.error('[paste:upload]', error));
}
