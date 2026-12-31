import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

import { HAND_LINK_WIRE_PROFILE } from '../../shared/contracts/machines.ts';
import type { HandWireFrame, MachineChildReply } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import type { HomeChildren } from '../agent-api/home-children.ts';
import { decodeHandChunk } from './core/hand-link-core.ts';
import type { HandChunkProgress } from './core/hand-link-core.ts';
import type { LinkedHome } from './linked-home-requests.ts';

const CHUNK_UPLOAD_IDLE_TIMEOUT_MS = 30_000;
const MAX_IN_FLIGHT_CHUNK_UPLOADS = 16;

type HandUploadChildren = Pick<HomeChildren, 'reserveSyncSlot'>;

interface ActiveChunkUpload {
  bundleDir: string | null;
  savedPath: string | null;
  writeStream: fs.WriteStream | null;
  writeError: Error | null;
  progress: HandChunkProgress;
  commit: (bundlePath: string, bundleDir: string) => { status: number; body: MachineChildReply };
  release: () => void;
  idleTimer: TimerHandle;
  writeChain: Promise<void>;
  phase: 'open' | 'closed';
}

interface ChunkUploadStart {
  rpcId: string;
  expectedBytes: number | null;
  home: LinkedHome;
  childId: string;
  children: HandUploadChildren;
  reply: (status: number, body: MachineChildReply) => void;
}

interface ChunkTrackerRuntime {
  uploadsByRpcId: Map<string, ActiveChunkUpload>;
  setTimeoutFn: SetTimeoutFn;
  clearTimeoutFn: ClearTimeoutFn;
  logger: Pick<Console, 'warn'>;
}

function sendHandFrameWithCallback(socket: WebSocket, frame: HandWireFrame, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true || socket.readyState !== WebSocket.OPEN) return Promise.resolve(false);
  return new Promise((resolve) => {
    let isDone = false;
    const finish = (isSent: boolean): void => {
      if (isDone) return;
      isDone = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(isSent);
    };
    const onAbort = (): void => { finish(false); };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.send(JSON.stringify(frame), (sendError) => { finish(sendError === undefined || sendError === null); });
  });
}

function splitChunkPieces(partBuffer: Buffer): Buffer[] {
  const pieces: Buffer[] = [];
  for (let offset = 0; offset < partBuffer.length; offset += HAND_LINK_WIRE_PROFILE.chunkBytes) {
    pieces.push(partBuffer.subarray(offset, Math.min(offset + HAND_LINK_WIRE_PROFILE.chunkBytes, partBuffer.length)));
  }
  return pieces;
}

function sendChunkFrame(
  socket: WebSocket,
  chunkSpec: { rpcId: string; seq: number; chunk: Buffer; isLast: boolean },
  signal: AbortSignal,
): Promise<boolean> {
  return sendHandFrameWithCallback(
    socket,
    { type: 'rpc-chunk', id: chunkSpec.rpcId, seq: chunkSpec.seq, dataBase64: chunkSpec.chunk.toString('base64'), isLast: chunkSpec.isLast },
    signal,
  );
}

async function flushPieces(
  socket: WebSocket,
  rpcId: string,
  pieces: readonly Buffer[],
  cursor: { seq: number; queuedChunk: Buffer | null; signal: AbortSignal },
): Promise<boolean> {
  for (const piece of pieces) {
    if (cursor.signal.aborted) return false;
    if (cursor.queuedChunk !== null) {
      if (!(await sendChunkFrame(socket, { rpcId, seq: cursor.seq, chunk: cursor.queuedChunk, isLast: false }, cursor.signal))) return false;
      cursor.seq += 1;
    }
    cursor.queuedChunk = piece;
  }
  return true;
}

async function streamBundleChunks(socket: WebSocket, rpcId: string, filePath: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  const fileStream = fs.createReadStream(filePath, { highWaterMark: HAND_LINK_WIRE_PROFILE.chunkBytes });
  const stopStream = (): void => { fileStream.destroy(); };
  signal.addEventListener('abort', stopStream, { once: true });
  const cursor: { seq: number; queuedChunk: Buffer | null; signal: AbortSignal } = { seq: 0, queuedChunk: null, signal };
  try {
    for await (const rawPart of fileStream) {
      if (signal.aborted) return false;
      const partBuffer = Buffer.isBuffer(rawPart) ? rawPart : Buffer.from(rawPart as Uint8Array);
      if (!(await flushPieces(socket, rpcId, splitChunkPieces(partBuffer), cursor))) return false;
    }
    if (signal.aborted || cursor.queuedChunk === null) return false;
    return await sendChunkFrame(socket, { rpcId, seq: cursor.seq, chunk: cursor.queuedChunk, isLast: true }, signal);
  } catch {
    return false;
  } finally {
    signal.removeEventListener('abort', stopStream);
    fileStream.destroy();
  }
}

function writeBufferToStream(stream: fs.WriteStream, chunk: Buffer): Promise<void> {
  if (stream.destroyed || stream.errored) return Promise.reject(stream.errored ?? new Error('stream closed'));
  return new Promise((resolve, reject) => {
    const onError = (writeError: Error): void => { stream.off('drain', onDrain); reject(writeError); };
    const onDrain = (): void => { stream.off('error', onError); resolve(); };
    stream.once('error', onError);
    if (stream.write(chunk)) { stream.off('error', onError); resolve(); return; }
    stream.once('drain', onDrain);
  });
}

function finishWriteStream(stream: fs.WriteStream): Promise<void> {
  if (stream.destroyed || stream.errored) return Promise.reject(stream.errored ?? new Error('stream closed'));
  return new Promise((resolve, reject) => {
    const onError = (closeError: Error): void => { stream.off('finish', onFinish); reject(closeError); };
    const onFinish = (): void => { stream.off('error', onError); resolve(); };
    stream.once('error', onError);
    stream.once('finish', onFinish);
    stream.end();
  });
}

function logUploadError(logger: Pick<Console, 'warn'>, label: string): (uploadError: unknown) => void {
  return (uploadError: unknown) => { logger.warn(`[hand-client] ${label}: ${errorMessage(uploadError)}`); };
}

async function abortTrackedUpload(
  tracker: ChunkTrackerRuntime,
  rpcId: string,
  sendReply?: (status: number, body: MachineChildReply) => void,
  status = 400,
  error = 'WIP bundle upload aborted',
): Promise<void> {
  const upload = tracker.uploadsByRpcId.get(rpcId);
  if (upload === undefined) return;
  tracker.uploadsByRpcId.delete(rpcId);
  upload.phase = 'closed';
  tracker.clearTimeoutFn(upload.idleTimer);
  upload.writeStream?.destroy();
  upload.release();
  if (upload.bundleDir !== null) {
    await fsp.rm(upload.bundleDir, { recursive: true, force: true }).catch((removeError: unknown) => {
      tracker.logger.warn(`[hand-client] could not remove temp upload dir ${upload.bundleDir}: ${errorMessage(removeError)}`);
    });
  }
  sendReply?.(status, { ok: false, error });
}

function startTrackedUpload(tracker: ChunkTrackerRuntime, request: ChunkUploadStart): void {
  if (tracker.uploadsByRpcId.has(request.rpcId) || tracker.uploadsByRpcId.size >= MAX_IN_FLIGHT_CHUNK_UPLOADS) {
    request.reply(429, { ok: false, error: 'too many concurrent WIP sync uploads' });
    return;
  }
  const reserved = request.children.reserveSyncSlot(request.home, request.childId);
  if (!reserved.ok) {
    request.reply(reserved.reply.status, reserved.reply.body);
    return;
  }
  const idleTimer = unrefTimer(tracker.setTimeoutFn(() => {
    abortTrackedUpload(tracker, request.rpcId, request.reply, 408, 'WIP bundle upload timed out').catch(logUploadError(tracker.logger, 'timeout abort failed'));
  }, CHUNK_UPLOAD_IDLE_TIMEOUT_MS));
  const upload: ActiveChunkUpload = {
    bundleDir: null, savedPath: null, writeStream: null, writeError: null,
    progress: { nextSeq: 0, receivedBytes: 0, expectedBytes: request.expectedBytes },
    commit: reserved.reservation.commit, release: reserved.reservation.release,
    idleTimer, writeChain: Promise.resolve(), phase: 'open',
  };
  upload.writeChain = fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-hand-rx-')).then(async (bundleDir) => {
    if (upload.phase === 'closed') {
      await fsp.rm(bundleDir, { recursive: true, force: true }).catch(logUploadError(tracker.logger, 'cleanup after early close failed'));
      return;
    }
    upload.bundleDir = bundleDir;
    upload.savedPath = path.join(bundleDir, 'wip.bundle');
    const writeStream = fs.createWriteStream(upload.savedPath, { mode: 0o600 });
    writeStream.on('error', (streamError) => {
      upload.writeError = streamError;
      if (upload.phase === 'open') {
        abortTrackedUpload(tracker, request.rpcId, request.reply, 500, 'could not store WIP bundle').catch(logUploadError(tracker.logger, 'stream error abort failed'));
      }
    });
    upload.writeStream = writeStream;
  }).catch(() => abortTrackedUpload(tracker, request.rpcId, request.reply, 500, 'could not create temp directory for WIP bundle'));
  tracker.uploadsByRpcId.set(request.rpcId, upload);
}

function isUploadAborted(upload: ActiveChunkUpload): boolean {
  return upload.phase === 'closed' || upload.writeError !== null;
}

async function commitCompletedUpload(
  tracker: ChunkTrackerRuntime,
  rpcId: string,
  upload: ActiveChunkUpload,
  reply: (status: number, body: MachineChildReply) => void,
): Promise<void> {
  if (isUploadAborted(upload) || upload.writeStream === null || upload.savedPath === null || upload.bundleDir === null) {
    await abortTrackedUpload(tracker, rpcId, reply, 500, 'could not store WIP bundle');
    return;
  }
  await finishWriteStream(upload.writeStream);
  if (isUploadAborted(upload)) return;
  tracker.uploadsByRpcId.delete(rpcId);
  upload.phase = 'closed';
  tracker.clearTimeoutFn(upload.idleTimer);
  const staged = upload.commit(upload.savedPath, upload.bundleDir);
  upload.release();
  if (!staged.body.ok) {
    await fsp.rm(upload.bundleDir, { recursive: true, force: true }).catch(logUploadError(tracker.logger, 'rejected bundle dir cleanup failed'));
  }
  reply(staged.status, staged.body);
}

function appendTrackedChunk(
  tracker: ChunkTrackerRuntime,
  chunk: Extract<HandWireFrame, { type: 'rpc-chunk' }>,
  reply: (status: number, body: MachineChildReply) => void,
): void {
  const upload = tracker.uploadsByRpcId.get(chunk.id);
  if (upload === undefined || upload.phase === 'closed') return;
  tracker.clearTimeoutFn(upload.idleTimer);
  upload.idleTimer = unrefTimer(tracker.setTimeoutFn(() => {
    abortTrackedUpload(tracker, chunk.id, reply, 408, 'WIP bundle upload timed out').catch(logUploadError(tracker.logger, 'timeout abort failed'));
  }, CHUNK_UPLOAD_IDLE_TIMEOUT_MS));
  const decoded = decodeHandChunk(chunk, upload.progress);
  if (!decoded.ok) {
    abortTrackedUpload(tracker, chunk.id, reply, decoded.status, decoded.error).catch(logUploadError(tracker.logger, 'invalid chunk abort failed'));
    return;
  }
  upload.progress = decoded.nextProgress;
  upload.writeChain = upload.writeChain.then(async () => {
    if (upload.phase === 'closed' || upload.writeStream === null || upload.writeError !== null) return;
    try {
      if (decoded.bytes.length > 0) await writeBufferToStream(upload.writeStream, decoded.bytes);
      if (chunk.isLast) await commitCompletedUpload(tracker, chunk.id, upload, reply);
    } catch {
      await abortTrackedUpload(tracker, chunk.id, reply, 500, 'could not store WIP bundle');
    }
  });
}

function createChunkUploadTracker(options: Omit<ChunkTrackerRuntime, 'uploadsByRpcId'>) {
  const tracker: ChunkTrackerRuntime = { ...options, uploadsByRpcId: new Map() };
  return {
    startUpload: (request: ChunkUploadStart) => startTrackedUpload(tracker, request),
    appendChunk: (chunk: Extract<HandWireFrame, { type: 'rpc-chunk' }>, reply: (status: number, body: MachineChildReply) => void) => appendTrackedChunk(tracker, chunk, reply),
    abortAll: async () => { await Promise.all([...tracker.uploadsByRpcId.keys()].map((rpcId) => abortTrackedUpload(tracker, rpcId))); },
  };
}

export { createChunkUploadTracker, logUploadError, sendHandFrameWithCallback, streamBundleChunks };
