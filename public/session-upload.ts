import { clearHeaderError, reportHeaderError } from './action-status.ts';
import { serverOfSession } from './control-ws.ts';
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

export async function uploadFileToSession(sessionId: string, file: File): Promise<boolean> {
  return (await uploadFilesToSession(sessionId, [file])).length > 0;
}

export async function uploadFilesToSession(sessionId: string, files: readonly File[]): Promise<File[]> {
  clearHeaderError(UPLOAD_ERROR_SOURCE, sessionId);
  const upload = { sessionId };
  runningUploads.add(upload);
  const uploadedFiles: File[] = [];
  try {
    for (const file of files) {
      if (await attemptFileUpload(sessionId, file)) uploadedFiles.push(file);
    }
  } finally {
    runningUploads.delete(upload);
    for (const listener of uploadEndListeners) listener();
  }
  return uploadedFiles;
}

async function attemptFileUpload(sessionId: string, file: File): Promise<boolean> {
  const outcome = await transferOverSocket(
    { kind: 'upload', sessionId, encodedFileName: encodeURIComponent(file.name), contentType: file.type, sizeBytes: file.size },
    { server: serverOfSession(sessionId), silenceLimitMs: UPLOAD_SILENCE_LIMIT_MS, file },
  );
  if (outcome.kind === 'lost') {
    reportHeaderError({ source: UPLOAD_ERROR_SOURCE, sessionId, message: `The connection dropped before the server confirmed ${file.name}. If its path is not in the terminal, drop the file again.` });
    return false;
  }
  if (outcome.status === 200) return true;
  reportHeaderError({ source: UPLOAD_ERROR_SOURCE, sessionId, message: uploadErrorText(outcome.status, await outcome.body.text(), file.name) });
  return false;
}

function uploadErrorText(status: number, replyText: string, fileName: string): string {
  try {
    const body = JSON.parse(replyText) as { error?: unknown } | null;
    if (body && typeof body.error === 'string') return `${fileName} was not uploaded: ${body.error.replace(/\.$/, '')}. Fix that, then drop the file again.`;
  } catch {
  }
  return `${fileName} was not uploaded (HTTP ${status}). Drop the file again, or check the Glimmervoid terminal for errors.`;
}
