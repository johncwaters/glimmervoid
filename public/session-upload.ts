import { clearHeaderError, reportHeaderError } from './action-status.ts';
import { transferOverSocket } from './transfer-socket.ts';

const UPLOAD_ERROR_SOURCE = 'Upload';
const UPLOAD_SILENCE_LIMIT_MS = 60_000;

export async function uploadFileToSession(sessionId: string, file: File): Promise<boolean> {
  clearHeaderError(UPLOAD_ERROR_SOURCE, sessionId);
  return attemptFileUpload(sessionId, file);
}

export async function uploadFilesToSession(sessionId: string, files: readonly File[]): Promise<File[]> {
  clearHeaderError(UPLOAD_ERROR_SOURCE, sessionId);
  const uploadedFiles: File[] = [];
  for (const file of files) {
    if (await attemptFileUpload(sessionId, file)) uploadedFiles.push(file);
  }
  return uploadedFiles;
}

async function attemptFileUpload(sessionId: string, file: File): Promise<boolean> {
  const outcome = await transferOverSocket(
    { kind: 'upload', sessionId, encodedFileName: encodeURIComponent(file.name), contentType: file.type, sizeBytes: file.size },
    { silenceLimitMs: UPLOAD_SILENCE_LIMIT_MS, file },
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
