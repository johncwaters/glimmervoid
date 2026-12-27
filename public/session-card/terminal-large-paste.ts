import type { SessionUi } from './card-registry.ts';
import { uploadLargePasteFile } from '../session-upload.ts';
import { LARGE_PASTE_FILENAME, LARGE_PASTE_MIME_TYPE, formatLargePasteNotice } from './terminal-input-core.ts';
import { showTerminalNotice } from './terminal-notices.ts';

interface InFlightLargePastes {
  count: number;
  failedError: string | null;
  lastUploadedBytes: number;
}

const inFlightLargePastesBySessionUi = new WeakMap<SessionUi, InFlightLargePastes>();

export function hasInFlightLargePaste(ui: SessionUi): boolean {
  return (inFlightLargePastesBySessionUi.get(ui)?.count ?? 0) > 0;
}

export function clearInFlightLargePastes(ui: SessionUi): void {
  inFlightLargePastesBySessionUi.delete(ui);
}

function finishLargePasteBatch(
  ui: SessionUi,
  batchState: InFlightLargePastes,
  onBatchFinished: (ui: SessionUi, hasFailure: boolean) => void,
): void {
  batchState.count -= 1;
  if (batchState.count > 0) return;
  if (inFlightLargePastesBySessionUi.get(ui) !== batchState) return;
  inFlightLargePastesBySessionUi.delete(ui);
  if (ui.abortController.signal.aborted) return;
  if (batchState.failedError !== null) {
    showTerminalNotice(ui, 'clipboard', 'error', batchState.failedError);
    onBatchFinished(ui, true);
    return;
  }
  showTerminalNotice(ui, 'clipboard', 'ok', formatLargePasteNotice(batchState.lastUploadedBytes));
  onBatchFinished(ui, false);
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
  let batchState: InFlightLargePastes | null = null;
  if (ui) {
    batchState = inFlightLargePastesBySessionUi.get(ui) ?? { count: 0, failedError: null, lastUploadedBytes: 0 };
    batchState.count += 1;
    inFlightLargePastesBySessionUi.set(ui, batchState);
    showTerminalNotice(ui, 'clipboard', 'busy', 'Saving large paste to a file...');
  }
  uploadLargePasteFile(sessionId, file).then(
    (uploadOutcome) => {
      if (!ui || !batchState) return;
      if (uploadOutcome.ok) batchState.lastUploadedBytes = file.size;
      if (!uploadOutcome.ok) batchState.failedError = uploadOutcome.error;
      finishLargePasteBatch(ui, batchState, onBatchFinished);
    },
    (error: unknown) => {
      console.error('[paste:upload]', error);
      if (!ui || !batchState) return;
      batchState.failedError = 'The pasted text was not uploaded. Paste again.';
      finishLargePasteBatch(ui, batchState, onBatchFinished);
    },
  );
}
