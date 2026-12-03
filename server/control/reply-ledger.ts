import type { ControlSocket } from '../backend/backend-websockets.ts';

type LedgerEntry =
  | { state: 'in-flight'; answeringSocket: ControlSocket; askedOnSocket: ControlSocket; expiresAtMs: number; admittedAtMonotonicMs: number; resentOnWatchNumber: number | null }
  | { state: 'settled'; frame: string; expiresAtMs: number; admittedAtMonotonicMs: number; resentOnWatchNumber: number | null }
  | { state: 'lost'; expiresAtMs: number; admittedAtMonotonicMs: number; resentOnWatchNumber: number | null };

type Admission = 'run' | 'replayed' | 'rerouted' | 'forgotten' | 'late-original';

interface AdmittedRequest {
  canRunTwice: boolean;
  madeAgoMs: number | null;
}

interface ReplyLedgerOptions {
  monotonicNowMs: () => number;
  keepMs: number;
  maxEntries: number;
}

const OPEN_READY_STATE = 1;

function requestIdNeedleOf(requestId: string): string {
  return `"requestId":${JSON.stringify(requestId)}`;
}

function createReplyLedger({ monotonicNowMs, keepMs, maxEntries }: ReplyLedgerOptions) {
  const entryByRequestId = new Map<string, LedgerEntry>();
  const inFlightRequestIdsBySocket = new Map<ControlSocket, Set<string>>();
  const watchedBySocket = new WeakMap<ControlSocket, { realSend: ControlSocket['send']; watchNumber: number }>();
  let watchedSocketCount = 0;
  let memoryCompleteSinceMs: number | null = null;

  function forgetInFlight(requestId: string, askedOnSocket: ControlSocket): void {
    const inFlightRequestIds = inFlightRequestIdsBySocket.get(askedOnSocket);
    if (!inFlightRequestIds) return;
    inFlightRequestIds.delete(requestId);
    if (inFlightRequestIds.size === 0) inFlightRequestIdsBySocket.delete(askedOnSocket);
  }

  function dropEntry(requestId: string): void {
    const entry = entryByRequestId.get(requestId);
    if (entry?.state === 'in-flight') forgetInFlight(requestId, entry.askedOnSocket);
    entryByRequestId.delete(requestId);
  }

  function loseEntry(requestId: string, { admittedAtMonotonicMs }: LedgerEntry): void {
    memoryCompleteSinceMs = Math.max(memoryCompleteSinceMs ?? 0, admittedAtMonotonicMs);
    dropEntry(requestId);
  }

  function rememberedForMs(): number {
    if (memoryCompleteSinceMs === null) return 0;
    return Math.min(keepMs, monotonicNowMs() - memoryCompleteSinceMs);
  }

  function sweepExpired(): void {
    const sweptAtMs = monotonicNowMs();
    for (const [requestId, entry] of entryByRequestId) {
      if (entry.expiresAtMs <= sweptAtMs) loseEntry(requestId, entry);
    }
  }

  function trimToCapacity(): void {
    for (const [requestId, entry] of entryByRequestId) {
      if (entryByRequestId.size < maxEntries) return;
      loseEntry(requestId, entry);
    }
  }

  function sendThroughRealSend(socket: ControlSocket, frame: string | Buffer, callback?: (error?: Error) => void): void {
    const realSend = watchedBySocket.get(socket)?.realSend ?? socket.send.bind(socket);
    realSend(frame, callback);
  }

  function settledRequestIdOf(socket: ControlSocket, frame: string): string | null {
    const inFlightRequestIds = inFlightRequestIdsBySocket.get(socket);
    if (!inFlightRequestIds) return null;
    for (const requestId of inFlightRequestIds) {
      if (frame.includes(requestIdNeedleOf(requestId))) return requestId;
    }
    return null;
  }

  function deliverAnswer(askedOnSocket: ControlSocket, frame: string, callback?: (error?: Error) => void): void {
    const requestId = settledRequestIdOf(askedOnSocket, frame);
    const entry = requestId === null ? undefined : entryByRequestId.get(requestId);
    if (requestId === null || entry?.state !== 'in-flight') {
      sendThroughRealSend(askedOnSocket, frame, callback);
      return;
    }
    forgetInFlight(requestId, askedOnSocket);
    entryByRequestId.delete(requestId);
    entryByRequestId.set(requestId, { state: 'settled', frame, expiresAtMs: monotonicNowMs() + keepMs, admittedAtMonotonicMs: entry.admittedAtMonotonicMs, resentOnWatchNumber: entry.resentOnWatchNumber });
    const answeringSocket = entry.answeringSocket.readyState === OPEN_READY_STATE ? entry.answeringSocket : askedOnSocket;
    sendThroughRealSend(answeringSocket, frame, callback);
  }

  function watch(socket: ControlSocket): void {
    memoryCompleteSinceMs ??= monotonicNowMs();
    if (watchedBySocket.has(socket)) return;
    watchedSocketCount += 1;
    watchedBySocket.set(socket, { realSend: socket.send.bind(socket), watchNumber: watchedSocketCount });
    socket.send = (outgoingFrame, callback) => {
      if (typeof outgoingFrame !== 'string' || !inFlightRequestIdsBySocket.has(socket)) {
        sendThroughRealSend(socket, outgoingFrame, callback);
        return;
      }
      deliverAnswer(socket, outgoingFrame, callback);
    };
  }

  function watchNumberOf(socket: ControlSocket): number | null {
    return watchedBySocket.get(socket)?.watchNumber ?? null;
  }

  function isLateOriginal(requestId: string, socket: ControlSocket): boolean {
    const resentOnWatchNumber = entryByRequestId.get(requestId)?.resentOnWatchNumber ?? null;
    const watchNumber = watchNumberOf(socket);
    return resentOnWatchNumber !== null && watchNumber !== null && watchNumber < resentOnWatchNumber;
  }

  function admit(requestId: string, socket: ControlSocket, { canRunTwice, madeAgoMs }: AdmittedRequest): Admission {
    if (requestId.length === 0 || canRunTwice) return 'run';
    sweepExpired();
    if (madeAgoMs === null && isLateOriginal(requestId, socket)) return 'late-original';
    if (madeAgoMs === null) dropEntry(requestId);
    const entry = entryByRequestId.get(requestId);
    if (entry?.state === 'lost') return 'forgotten';
    if (entry?.state === 'settled') {
      sendThroughRealSend(socket, entry.frame);
      return 'replayed';
    }
    if (entry?.state === 'in-flight') {
      entry.answeringSocket = socket;
      return 'rerouted';
    }
    if (madeAgoMs !== null && madeAgoMs >= rememberedForMs()) return 'forgotten';
    trimToCapacity();
    entryByRequestId.set(requestId, { state: 'in-flight', answeringSocket: socket, askedOnSocket: socket, expiresAtMs: Number.POSITIVE_INFINITY, admittedAtMonotonicMs: monotonicNowMs(), resentOnWatchNumber: madeAgoMs === null ? null : watchNumberOf(socket) });
    const inFlightRequestIds = inFlightRequestIdsBySocket.get(socket) ?? new Set<string>();
    inFlightRequestIds.add(requestId);
    inFlightRequestIdsBySocket.set(socket, inFlightRequestIds);
    return 'run';
  }

  function release(requestId: string): void {
    const entry = entryByRequestId.get(requestId);
    if (entry?.state !== 'in-flight') return;
    forgetInFlight(requestId, entry.askedOnSocket);
    entryByRequestId.set(requestId, { state: 'lost', expiresAtMs: monotonicNowMs() + keepMs, admittedAtMonotonicMs: entry.admittedAtMonotonicMs, resentOnWatchNumber: entry.resentOnWatchNumber });
  }

  function noteHandlerReturned(requestId: string): void {
    const entry = entryByRequestId.get(requestId);
    if (entry?.state === 'in-flight') entry.expiresAtMs = monotonicNowMs() + keepMs;
  }

  function answeringSocketOf(requestId: string | null | undefined, fallbackSocket: ControlSocket): ControlSocket {
    if (typeof requestId !== 'string' || requestId.length === 0) return fallbackSocket;
    const entry = entryByRequestId.get(requestId);
    if (entry?.state !== 'in-flight') return fallbackSocket;
    return entry.answeringSocket.readyState === OPEN_READY_STATE ? entry.answeringSocket : fallbackSocket;
  }

  return { watch, admit, release, noteHandlerReturned, answeringSocketOf };
}

export { createReplyLedger };
