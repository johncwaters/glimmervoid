import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { Session } from '../../../session/sessions.ts';
import { clock } from '../../../shared/clock.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../../shared/timer-deps.ts';
import type { TimerHandle } from '../../../shared/timer-deps.ts';
import { MAX_UPLOAD_BYTES, exceedsUploadCap, formatDeliveredUploadPath, planUploadRetention } from '../../core/upload-core.ts';

const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 60_000;

async function sweepSessionUploads(dir: string, justWritten: string, sess: Session): Promise<void> {
  let entries: string[] | null = null;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return;
  }
  const heldNames = sess.chatOutboxEntries.flatMap((entry) => entry.attachments);
  for (const name of planUploadRetention(entries, { justWritten, heldNames, nowMs: clock.nowMs() })) {
    try {
      await fsp.unlink(path.join(dir, name));
    } catch {}
  }
}

type StreamFailureReason = 'over-cap' | 'write-failed' | 'aborted' | 'timed-out';

type StreamToFileOutcome =
  | { ok: true; sizeBytes: number }
  | { ok: false; reason: StreamFailureReason; bytesReceived: number };

function closeStalledRequest(request: Request, response: Response): void {
  if (!response.headersSent && !response.destroyed && !response.writableEnded) {
    response.setHeader('Connection', 'close');
    response.once('finish', () => { request.destroy(); });
    return;
  }
  request.destroy();
}

function createUploadTimer(durationMs: number | undefined, onExpire: () => void): { reset(): void; clear(): void } {
  let handle: TimerHandle | null = null;
  const clear = () => {
    if (handle === null) return;
    DEFAULT_TIMER_FNS.clearTimeoutFn(handle);
    handle = null;
  };
  const reset = () => {
    clear();
    if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return;
    handle = unrefTimer(DEFAULT_TIMER_FNS.setTimeoutFn(() => { handle = null; onExpire(); }, durationMs));
  };
  return { reset, clear };
}

function unlinkAfterClose(writeStreamClosed: Promise<unknown>, savedPath: string): Promise<void> {
  return writeStreamClosed.then(() => fsp.rm(savedPath, { force: true })).then(() => {}, () => {});
}

function streamRequestToFile({ req, res, savedPath, capBytes, idleTimeoutMs = DEFAULT_UPLOAD_IDLE_TIMEOUT_MS, maxDurationMs }: {
  req: Request;
  res: Response;
  savedPath: string;
  capBytes: number;
  idleTimeoutMs?: number;
  maxDurationMs?: number;
}): Promise<StreamToFileOutcome> {
  if (req.destroyed || (req.closed && !req.complete)) {
    return Promise.resolve({ ok: false, reason: 'aborted', bytesReceived: 0 });
  }
  return new Promise((resolve) => {
    const writeStream = fs.createWriteStream(savedPath, { mode: 0o600 });
    const writeStreamClosed = new Promise((resolveClosed) => writeStream.once('close', resolveClosed));
    let bytesReceived = 0;
    let isSettled = false;
    const clearTimers = () => { idleTimer.clear(); totalTimer.clear(); };
    const fail = (reason: StreamFailureReason) => {
      if (isSettled) return;
      isSettled = true;
      clearTimers();
      const outcome: StreamToFileOutcome = { ok: false, reason, bytesReceived };
      void unlinkAfterClose(writeStreamClosed, savedPath).then(() => resolve(outcome));
    };
    const stopWritingAndDrain = () => { req.unpipe(writeStream); writeStream.destroy(); req.resume(); };
    const expireUpload = () => {
      if (isSettled) return;
      req.unpipe(writeStream);
      writeStream.destroy();
      req.pause();
      fail('timed-out');
      closeStalledRequest(req, res);
    };
    const idleTimer = createUploadTimer(idleTimeoutMs, expireUpload);
    const totalTimer = createUploadTimer(maxDurationMs, expireUpload);
    writeStream.on('error', () => { stopWritingAndDrain(); fail('write-failed'); });
    writeStream.on('finish', () => { if (isSettled) return; isSettled = true; clearTimers(); resolve({ ok: true, sizeBytes: bytesReceived }); });
    req.on('data', (chunk: Buffer) => {
      if (isSettled) return;
      idleTimer.reset();
      bytesReceived += chunk.length;
      if (!exceedsUploadCap(bytesReceived, capBytes)) return;
      stopWritingAndDrain();
      fail('over-cap');
    });
    req.on('error', () => { writeStream.destroy(); fail('aborted'); });
    req.on('close', () => { if (!req.complete) { writeStream.destroy(); fail('aborted'); } });
    idleTimer.reset();
    totalTimer.reset();
    req.pipe(writeStream);
  });
}

const UPLOAD_OVER_CAP_ERROR = `file is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)}mb`;

const UPLOAD_FAILURE_REPLIES: Readonly<Record<StreamFailureReason, { readonly status: number; readonly error: string }>> = {
  'over-cap': { status: 413, error: UPLOAD_OVER_CAP_ERROR },
  'write-failed': { status: 500, error: 'could not store the upload' },
  aborted: { status: 400, error: 'upload failed' },
  'timed-out': { status: 408, error: 'upload timed out' },
};

function receiveUpload({ req, res, sess, dir, filename, savedPath, logger }: {
  req: Request;
  res: Response;
  sess: Session;
  dir: string;
  filename: string;
  savedPath: string;
  logger: Pick<Console, 'warn'>;
}): void {
  const answer = (status: number, body: Record<string, unknown>) => {
    if (!res.headersSent && !res.destroyed && !res.writableEnded) res.status(status).json(body);
  };
  void streamRequestToFile({ req, res, savedPath, capBytes: MAX_UPLOAD_BYTES }).then((outcome) => {
    if (!outcome.ok) {
      logger.warn(`[upload] session ${sess.id} refused: ${outcome.reason} after ${outcome.bytesReceived} bytes`);
      const failure = UPLOAD_FAILURE_REPLIES[outcome.reason];
      answer(failure.status, { error: failure.error });
      return;
    }
    if (!sess.deliver(`${formatDeliveredUploadPath(savedPath)} `, { when: 'now', submit: false }).ok) {
      logger.warn(`[upload] session ${sess.id} refused: session has no live terminal, after ${outcome.sizeBytes} bytes`);
      answer(409, { error: 'session has no live terminal' });
      fsp.unlink(savedPath).catch(() => {});
      return;
    }
    sess.noteOperatorDraft();
    answer(200, { ok: true, path: savedPath });
    void sweepSessionUploads(dir, filename, sess);
  });
}

export { UPLOAD_FAILURE_REPLIES, UPLOAD_OVER_CAP_ERROR, receiveUpload, streamRequestToFile };
