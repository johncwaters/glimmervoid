
import type { OutputRingSlice } from '../session/core/output-ring.ts';
import { SCREEN_RESET } from '../session/core/screen-keeper-core.ts';
import { unrefTimer } from '../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn } from '../shared/timer-deps.ts';

const OPEN = 1;

const DEFAULTS = Object.freeze({
  maxSendBuffer: 65536,
  highWaterMark: 1 << 20,
  lowWaterMark: 1 << 18,
  stallCloseMs: 10000,
});

interface WsSenderSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

interface WsSenderSource {
  getBufferSince(offset: number): OutputRingSlice;
}

interface WsSenderOptions {
  maxSendBuffer?: number;
  highWaterMark?: number;
  lowWaterMark?: number;
  stallCloseMs?: number;
  setImmediateFn?: (fn: () => void) => unknown;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  source?: WsSenderSource | null;
  startOffset?: number;
  isStartedPaused?: boolean;
  heldAttachSnapshot?: ScreenSnapshotForResume | null;
  onPausedData?: () => void;
}

interface ScreenSnapshotForResume {
  data: string;
  offset: number;
}

interface ResumeOutputInput {
  outputOffset: number;
  hasResizedWhilePaused: boolean;
  readScreenSnapshot: () => ScreenSnapshotForResume;
}

interface WsSender {
  onData(data: string): void;
  pauseOutput(): void;
  resumeOutput(input: ResumeOutputInput): void;
  markInputFlush(): void;
  sendImmediate(payload: string, rewindToOffset: number): boolean;
  sendOutOfBand(payload: string | Uint8Array, kind?: string): boolean;
  sendDroppable(payload: string | Uint8Array): boolean;
  destroy(): void;
}

function createWsSender(ws: WsSenderSocket, opts: WsSenderOptions = {}): WsSender {
  const cfg = {
    maxSendBuffer: opts.maxSendBuffer ?? DEFAULTS.maxSendBuffer,
    highWaterMark: opts.highWaterMark ?? DEFAULTS.highWaterMark,
    lowWaterMark: opts.lowWaterMark ?? DEFAULTS.lowWaterMark,
    stallCloseMs: opts.stallCloseMs ?? DEFAULTS.stallCloseMs,
  };
  const scheduleImmediate = opts.setImmediateFn || setImmediate;
  const setTimer = opts.setTimeoutFn || ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimeoutFn || clearTimeout;

  const source = opts.source || null;

  let sendBuffer = '';
  let sendScheduled = false;
  let flushNextData = false;
  let stallTimer: NodeJS.Timeout | null = null;
  let destroyed = false;
  const initialOffset = opts.startOffset || 0;
  let sentOffset = initialOffset;
  let desynced = false;
  const refusedOutOfBandByKind = new Map<string, string | Uint8Array>();
  let outputMode: 'streaming' | 'paused' | 'paused-snapshot-owed' = opts.isStartedPaused === true ? 'paused-snapshot-owed' : 'streaming';
  let heldAttachSnapshot = opts.heldAttachSnapshot ?? null;
  let pendingResetSnapshotReader: (() => ScreenSnapshotForResume) | null = null;
  const onPausedData = opts.onPausedData ?? (() => {});

  const bufferedAmount = () => ws.bufferedAmount || 0;
  const isOpen = () => ws.readyState === OPEN;
  const overHighWater = () => bufferedAmount() > cfg.highWaterMark;

  function armStallClose(): void {
    if (stallTimer !== null || destroyed) return;
    stallTimer = setTimer(() => {
      stallTimer = null;
      if (destroyed) return;
      maybeBackfill();
      flushRefusedOutOfBand();
      if (isOpen() && bufferedAmount() > cfg.lowWaterMark) {
        try { ws.close(1013, 'backpressure'); } catch {  }
      }
    }, cfg.stallCloseMs);
    unrefTimer(stallTimer);
  }

  function clearStall(): void {
    if (stallTimer !== null) {
      clearTimer(stallTimer);
      stallTimer = null;
    }
  }

  function flushRefusedOutOfBand(): void {
    if (refusedOutOfBandByKind.size === 0 || destroyed || !isOpen()) return;
    if (desynced || sendBuffer.length > 0 || overHighWater()) return;
    const pendingPayloads = [...refusedOutOfBandByKind.values()];
    refusedOutOfBandByKind.clear();
    for (const payload of pendingPayloads) ws.send(payload);
  }

  function maybeBackfill(): void {
    if (!desynced || !source || destroyed || outputMode !== 'streaming' || !isOpen()) return;
    if (overHighWater()) return;
    if (pendingResetSnapshotReader !== null) {
      const readSnapshot = pendingResetSnapshotReader;
      pendingResetSnapshotReader = null;
      resetToScreenSnapshot(readSnapshot(), readSnapshot);
      return;
    }
    const { data, end, evicted } = source.getBufferSince(sentOffset);
    if (evicted) ws.send(SCREEN_RESET + data);
    if (!evicted && data) ws.send(data);
    sentOffset = end;
    desynced = false;
    sendBuffer = '';
    clearStall();
    flushRefusedOutOfBand();
  }

  function flushSend(): void {
    sendScheduled = false;
    maybeBackfill();
    if (destroyed || sendBuffer.length === 0 || !isOpen()) return;
    if (overHighWater()) {
      sendBuffer = '';
      if (source) desynced = true;
      armStallClose();
      return;
    }
    clearStall();
    const buf = sendBuffer;
    sendBuffer = '';
    ws.send(buf);
    sentOffset += buf.length;
    flushRefusedOutOfBand();
  }

  function scheduleFlush(): void {
    if (sendScheduled) return;
    sendScheduled = true;
    scheduleImmediate(flushSend);
  }

  function onData(data: string): void {
    if (destroyed || !isOpen()) return;
    if (outputMode !== 'streaming') {
      onPausedData();
      return;
    }
    if (desynced && !overHighWater()) {
      maybeBackfill();
      return;
    }
    sendBuffer += data;
    if (flushNextData) {
      flushNextData = false;
      flushSend();
      return;
    }
    if (sendBuffer.length >= cfg.maxSendBuffer) {
      flushSend();
      return;
    }
    scheduleFlush();
  }

  function markInputFlush(): void {
    flushNextData = true;
  }

  function sendImmediate(payload: string, rewindToOffset: number): boolean {
    if (destroyed || !payload || !isOpen()) return false;
    if (overHighWater()) {
      if (source) {
        if (sentOffset !== initialOffset || sendBuffer.length !== 0) {
          console.error(
            '[ws-sender] sendImmediate drop on a non-fresh socket: sentOffset=%d ' +
            'initialOffset=%d sendBuffer.length=%d, live bytes may be replayed twice; recovering anyway.',
            sentOffset, initialOffset, sendBuffer.length,
          );
        }
        sentOffset = rewindToOffset;
        desynced = true;
      }
      armStallClose();
      return false;
    }
    clearStall();
    ws.send(payload);
    return true;
  }

  function sendOutOfBand(payload: string | Uint8Array, kind = 'default'): boolean {
    if (destroyed || !isOpen()) return false;
    flushSend();
    if (destroyed || !isOpen()) return false;
    if (desynced || sendBuffer.length > 0 || overHighWater()) {
      refusedOutOfBandByKind.set(kind, payload);
      armStallClose();
      return false;
    }
    ws.send(payload);
    return true;
  }

  function sendDroppable(payload: string | Uint8Array): boolean {
    if (destroyed || !isOpen()) return false;
    if (refusedOutOfBandByKind.size > 0 || desynced || sendBuffer.length > 0 || overHighWater()) return false;
    ws.send(payload);
    return true;
  }

  function pauseOutput(): void {
    if (destroyed || outputMode !== 'streaming') return;
    flushSend();
    outputMode = 'paused';
  }

  function resetToScreenSnapshot(snapshot: ScreenSnapshotForResume, retryReadSnapshot: () => ScreenSnapshotForResume): void {
    sendBuffer = '';
    if (overHighWater()) {
      if (source) {
        pendingResetSnapshotReader = retryReadSnapshot;
        desynced = true;
      }
      armStallClose();
      return;
    }
    pendingResetSnapshotReader = null;
    desynced = false;
    clearStall();
    ws.send(snapshot.data);
    sentOffset = snapshot.offset;
    flushRefusedOutOfBand();
  }

  function resumeOutput({ outputOffset, hasResizedWhilePaused, readScreenSnapshot }: ResumeOutputInput): void {
    if (destroyed || outputMode === 'streaming') return;
    const isScreenSnapshotOwed = outputMode === 'paused-snapshot-owed';
    outputMode = 'streaming';
    if (!source || !isOpen()) return;
    if (isScreenSnapshotOwed) {
      const attachSnapshot = heldAttachSnapshot;
      heldAttachSnapshot = null;
      const canResumeFromAttachSnapshot = attachSnapshot !== null
        && !hasResizedWhilePaused
        && outputOffset - attachSnapshot.offset <= cfg.maxSendBuffer;
      if (!canResumeFromAttachSnapshot) {
        resetToScreenSnapshot(readScreenSnapshot(), readScreenSnapshot);
        return;
      }
      if (outputOffset <= attachSnapshot.offset) {
        resetToScreenSnapshot(attachSnapshot, readScreenSnapshot);
        return;
      }
      const tail = source.getBufferSince(attachSnapshot.offset);
      if (tail.evicted) {
        resetToScreenSnapshot(readScreenSnapshot(), readScreenSnapshot);
        return;
      }
      resetToScreenSnapshot({ data: attachSnapshot.data + tail.data, offset: tail.end }, readScreenSnapshot);
      return;
    }
    const missedByteCount = outputOffset - sentOffset;
    if (missedByteCount <= 0 && !desynced) return;
    const canReplayMissedBytes = !hasResizedWhilePaused && missedByteCount <= cfg.maxSendBuffer;
    if (canReplayMissedBytes) {
      desynced = true;
      maybeBackfill();
      return;
    }
    resetToScreenSnapshot(readScreenSnapshot(), readScreenSnapshot);
  }

  function destroy(): void {
    destroyed = true;
    clearStall();
    refusedOutOfBandByKind.clear();
    heldAttachSnapshot = null;
    pendingResetSnapshotReader = null;
    sendBuffer = '';
    sendScheduled = false;
    flushNextData = false;
  }

  return { onData, pauseOutput, resumeOutput, markInputFlush, sendImmediate, sendOutOfBand, sendDroppable, destroy };
}

export { createWsSender };
export type { WsSender };
