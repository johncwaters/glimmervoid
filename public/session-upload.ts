import { clearHeaderError, reportHeaderError } from './action-status.ts';
import { serverOfSession } from './control-ws.ts';
import { notePageStep } from './page-life.ts';
import { transferOverSocket } from './transfer-socket.ts';

const UPLOAD_ERROR_SOURCE = 'Upload';
const UPLOAD_SILENCE_LIMIT_MS = 60_000;

const runningUploads = new Set<{ sessionId: string }>();
const uploadEndListeners = new Set<() => void>();

export function sessionsUploading(): string[] {
  return [...runningUploads].map(({ sessionId }) => sessionId);
}

export function onUploadEnded(listener: () => void): void {
  uploadEndListeners.add(listener);
}

type UploadAttemptResult = { ok: true } | { ok: false; error: string };

export async function uploadFileToSession(sessionId: string, file: File): Promise<boolean> {
  return (await uploadFilesToSession(sessionId, [file])).length > 0;
}

export async function uploadLargePasteFile(sessionId: string, file: File, signal?: AbortSignal): Promise<UploadAttemptResult> {
  const upload = { sessionId };
  runningUploads.add(upload);
  try {
    return await attemptFileUpload(sessionId, file, 'paste', signal);
  } finally {
    runningUploads.delete(upload);
    for (const listener of uploadEndListeners) listener();
  }
}

export async function uploadFilesToSession(sessionId: string, files: readonly File[]): Promise<File[]> {
  clearHeaderError(UPLOAD_ERROR_SOURCE, sessionId);
  const upload = { sessionId };
  runningUploads.add(upload);
  const uploadedFiles: File[] = [];
  try {
    for (const file of files) {
      if ((await attemptFileUpload(sessionId, file, 'drop')).ok) uploadedFiles.push(file);
    }
  } finally {
    runningUploads.delete(upload);
    for (const listener of uploadEndListeners) listener();
  }
  return uploadedFiles;
}

async function attemptFileUpload(sessionId: string, file: File, source: 'drop' | 'paste', signal?: AbortSignal): Promise<UploadAttemptResult> {
  notePageStep(`upload started (${file.type || 'no type'}, ${Math.ceil(file.size / 1024)} KB)`);
  const outcome = await transferOverSocket(
    { kind: 'upload', sessionId, encodedFileName: encodeURIComponent(file.name), contentType: file.type, sizeBytes: file.size },
    { server: serverOfSession(sessionId), silenceLimitMs: UPLOAD_SILENCE_LIMIT_MS, file, ...(signal ? { signal } : {}) },
  );
  notePageStep(`upload ended (${outcome.kind === 'lost' ? 'connection lost' : outcome.status})`);
  if (outcome.kind === 'lost') {
    const message = source === 'paste'
      ? 'The connection dropped before the server confirmed the pasted text. If its path is not in the terminal, paste again.'
      : `The connection dropped before the server confirmed ${file.name}. If its path is not in the terminal, drop the file again.`;
    if (source === 'drop' && !signal?.aborted) reportHeaderError({ source: UPLOAD_ERROR_SOURCE, sessionId, message });
    return { ok: false, error: message };
  }
  if (outcome.status === 200) return { ok: true };
  const message = uploadErrorText(outcome.status, await outcome.body.text(), file.name, source);
  if (source === 'drop' && !signal?.aborted) reportHeaderError({ source: UPLOAD_ERROR_SOURCE, sessionId, message });
  return { ok: false, error: message };
}

function uploadErrorText(status: number, replyText: string, fileName: string, source: 'drop' | 'paste'): string {
  const subject = source === 'paste' ? 'The pasted text' : fileName;
  const retryPhrase = source === 'paste' ? 'paste again' : 'drop the file again';
  const retrySentence = source === 'paste' ? 'Paste again' : 'Drop the file again';
  try {
    const body = JSON.parse(replyText) as { error?: unknown } | null;
    if (body && typeof body.error === 'string') return `${subject} was not uploaded: ${body.error.replace(/\.$/, '')}. Fix that, then ${retryPhrase}.`;
  } catch {
  }
  return `${subject} was not uploaded (HTTP ${status}). ${retrySentence}, or check the Glimmervoid terminal for errors.`;
}
