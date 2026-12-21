import inspector from 'node:inspector/promises';
import { performance } from 'node:perf_hooks';
import { getEnvironmentData, isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';

import { clock } from '../shared/clock.ts';
import {
  BLOCKING_CALL_SLOT_KEY,
  HangWatchdogStoreFile,
  MainToWatchdogMessage,
  WatchdogWorkerConfig,
  appendBoundedObservation,
  createHangDetector,
  extractTopStackFrames,
  readBlockingCallFromBuffer,
  transitionObservation,
  updateObservationById,
} from './core/hang-watchdog-core.ts';
import type { CpuProfileLike, HangObservation, WatchdogToMainMessage } from './core/hang-watchdog-core.ts';
import { loadJsonStateFileSync, writeJsonAtomicSync } from './json-file.ts';

const RECOVERY_CAPTURE_GRACE_MS = 150;

interface ActiveCapture {
  observationId: string;
  abortSleep: () => void;
  disconnect: () => void;
  finished: Promise<void>;
}

interface WorkerContext {
  config: WatchdogWorkerConfig;
  port: MessagePort;
  slotBuffer: SharedArrayBuffer | null;
  detector: ReturnType<typeof createHangDetector>;
  observations: HangObservation[];
  activeObservationId: string | null;
  activeCapture: ActiveCapture | null;
  sequence: number;
  isStopped: boolean;
  checkTimer: NodeJS.Timeout | null;
}

function readSlotBuffer(): SharedArrayBuffer | null {
  const value = getEnvironmentData(BLOCKING_CALL_SLOT_KEY);
  return value instanceof SharedArrayBuffer ? value : null;
}

function monotonicNowMs(): number | null {
  return process.platform === 'linux' ? performance.now() : null;
}

function currentBlockingCall(slotBuffer: SharedArrayBuffer | null) {
  if (slotBuffer === null) return null;
  return readBlockingCallFromBuffer(slotBuffer, performance.timeOrigin + performance.now());
}

function loadInitialObservations(storeFilePath: string): HangObservation[] {
  const loaded = loadJsonStateFileSync({
    filePath: storeFilePath,
    parse: (raw) => {
      const parsed = HangWatchdogStoreFile.safeParse(raw);
      return parsed.success ? parsed.data : null;
    },
    quarantine: false,
    includeNotDir: false,
  });
  return loaded.status === 'loaded' ? loaded.value.observations : [];
}

function persistObservations(storeFilePath: string, observations: readonly HangObservation[]): void {
  try {
    writeJsonAtomicSync(storeFilePath, { version: 1, observations }, { mkdir: true });
  } catch {
    return;
  }
}

function createAbortableDelay(durationMs: number): { promise: Promise<void>; cancel: () => void } {
  let resolveDelay: (() => void) | null = null;
  let timer: NodeJS.Timeout | null = null;
  const promise = new Promise<void>((resolve) => {
    resolveDelay = resolve;
    timer = setTimeout(() => {
      timer = null;
      resolve();
    }, durationMs);
  });
  function cancel(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    resolveDelay?.();
  }
  return { promise, cancel };
}

function launchMainStackCapture({ observationId, config, isStopped, onFrames, onDone }: {
  observationId: string;
  config: WatchdogWorkerConfig;
  isStopped: () => boolean;
  onFrames: (observationId: string, captured: ReturnType<typeof extractTopStackFrames>) => void;
  onDone: (observationId: string) => void;
}): ActiveCapture {
  const session = new inspector.Session();
  const windowDelay = createAbortableDelay(config.captureWindowMs);
  let isDisconnected = false;
  let deadlineTimer: NodeJS.Timeout | null = null;
  const disconnect = () => {
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    windowDelay.cancel();
    if (isDisconnected) return;
    isDisconnected = true;
    try {
      session.disconnect();
    } catch {
      return;
    }
  };
  deadlineTimer = setTimeout(disconnect, config.captureDeadlineMs);

  const finished = (async () => {
    try {
      session.connectToMainThread();
      await session.post('Profiler.enable');
      await session.post('Profiler.setSamplingInterval', { interval: config.samplingIntervalUs });
      await session.post('Profiler.start');
      await windowDelay.promise;
      if (isDisconnected || isStopped()) return;
      const stopped = await session.post('Profiler.stop') as { profile?: CpuProfileLike };
      await session.post('Profiler.disable');
      if (!stopped.profile || isStopped()) return;
      const captured = extractTopStackFrames(stopped.profile, config.packageRoot);
      if (captured.frames.length > 0 || captured.sampleCount > 0) onFrames(observationId, captured);
    } catch {
      return;
    } finally {
      disconnect();
      onDone(observationId);
    }
  })();

  return { observationId, abortSleep: windowDelay.cancel, disconnect, finished };
}

function findObservation(context: WorkerContext, id: string): HangObservation | null {
  return context.observations.find((observation) => observation.id === id) ?? null;
}

function updateObservation(context: WorkerContext, id: string, update: (current: HangObservation) => HangObservation): HangObservation | null {
  context.observations = updateObservationById(context.observations, id, update);
  persistObservations(context.config.storeFilePath, context.observations);
  return findObservation(context, id);
}

function makeObservationRecord({ config, sequence, tier, status, startedAtMs, detectedAtMs, durationMs, blockingCall }: {
  config: WatchdogWorkerConfig;
  sequence: number;
  tier: HangObservation['tier'];
  status: 'active' | 'recovered';
  startedAtMs: number;
  detectedAtMs: number;
  durationMs: number;
  blockingCall: HangObservation['blockingCall'];
}): HangObservation {
  return {
    id: `${config.parentPid}:${detectedAtMs}:${sequence}`,
    runId: config.runId,
    pid: config.parentPid,
    tier,
    status,
    startedAtMs: Math.round(startedAtMs),
    detectedAtMs,
    lastTickAtMs: detectedAtMs,
    durationMs: Math.round(durationMs),
    recoveredAtMs: status === 'recovered' ? detectedAtMs : null,
    blockingCall,
    stackFrames: [],
    sampleCount: 0,
  };
}

function startStackCapture(context: WorkerContext, observationId: string): void {
  if (!context.config.captureStack || context.isStopped || context.activeCapture !== null) return;
  context.activeCapture = launchMainStackCapture({
    observationId,
    config: context.config,
    isStopped: () => context.isStopped,
    onFrames: (id, captured) => {
      if (findObservation(context, id) === null) return;
      updateObservation(context, id, (current) => ({ ...current, stackFrames: captured.frames, sampleCount: captured.sampleCount }));
    },
    onDone: (id) => {
      if (context.activeCapture?.observationId === id) context.activeCapture = null;
    },
  });
}

function openWorkerObservation(context: WorkerContext, tier: HangObservation['tier'], startedAtMs: number, durationMs: number): void {
  context.sequence += 1;
  const record = makeObservationRecord({
    config: context.config,
    sequence: context.sequence,
    tier,
    status: 'active',
    startedAtMs,
    detectedAtMs: clock.nowMs(),
    durationMs,
    blockingCall: currentBlockingCall(context.slotBuffer),
  });
  context.activeObservationId = record.id;
  context.observations = appendBoundedObservation(context.observations, record);
  persistObservations(context.config.storeFilePath, context.observations);
  startStackCapture(context, record.id);
}

function endActiveBySleep(context: WorkerContext, nowMs: number): void {
  if (context.activeObservationId === null) return;
  updateObservation(context, context.activeObservationId, (current) => transitionObservation(current, 'ended-by-sleep', { lastTickAtMs: nowMs }));
  context.activeCapture?.disconnect();
  context.activeObservationId = null;
}

async function finishRecoveryDelivery(context: WorkerContext, observationId: string): Promise<void> {
  if (context.activeCapture !== null && context.activeCapture.observationId === observationId) {
    context.activeCapture.abortSleep();
    const graceDelay = createAbortableDelay(RECOVERY_CAPTURE_GRACE_MS);
    await Promise.race([context.activeCapture.finished, graceDelay.promise]);
    graceDelay.cancel();
  }
  if (context.isStopped) return;
  const latest = findObservation(context, observationId);
  if (latest === null) return;
  const message: WatchdogToMainMessage = { kind: 'stall-recovered', observation: latest };
  context.port.postMessage(message);
}

function handleWorkerTick(context: WorkerContext): void {
  if (context.isStopped) return;
  const nowMs = clock.nowMs();
  const action = context.detector.onTick(nowMs, monotonicNowMs());
  if (action.kind === 'none' || action.kind === 'sleep-gap') return;
  if (action.kind === 'ended-by-sleep') {
    endActiveBySleep(context, nowMs);
    return;
  }
  if (action.kind === 'stall-detected') {
    openWorkerObservation(context, 'stall', action.startedAtMs, action.durationMs);
    return;
  }
  if (action.kind === 'hang-detected') {
    openWorkerObservation(context, 'hang', action.startedAtMs, action.durationMs);
    return;
  }
  if (context.activeObservationId === null) return;
  const existing = findObservation(context, context.activeObservationId);
  const nextBlockingCall = currentBlockingCall(context.slotBuffer) ?? existing?.blockingCall ?? null;
  if (action.kind === 'escalated-to-hang') {
    updateObservation(context, context.activeObservationId, (current) => ({ ...current, tier: 'hang', durationMs: Math.round(action.durationMs), lastTickAtMs: nowMs, blockingCall: nextBlockingCall }));
    if ((existing?.stackFrames.length ?? 0) === 0) startStackCapture(context, context.activeObservationId);
    return;
  }
  updateObservation(context, context.activeObservationId, (current) => ({ ...current, durationMs: Math.round(action.durationMs), lastTickAtMs: nowMs, blockingCall: nextBlockingCall }));
}

function handleWorkerHeartbeat(context: WorkerContext): void {
  const nowMs = clock.nowMs();
  const action = context.detector.onHeartbeat(nowMs, monotonicNowMs());
  if (action.kind === 'none') return;
  if (action.kind === 'ended-by-sleep') {
    endActiveBySleep(context, nowMs);
    return;
  }
  if (action.kind === 'recovered') {
    const recoveredId = context.activeObservationId;
    context.activeObservationId = null;
    if (recoveredId === null) return;
    updateObservation(context, recoveredId, (current) => transitionObservation(current, 'recovered', {
      tier: action.tier,
      durationMs: Math.round(action.durationMs),
      lastTickAtMs: nowMs,
      recoveredAtMs: nowMs,
    }));
    finishRecoveryDelivery(context, recoveredId).catch(() => {
      context.activeCapture?.disconnect();
    });
    return;
  }
  if (action.kind !== 'missed-stall') return;
  context.sequence += 1;
  const record = makeObservationRecord({
    config: context.config,
    sequence: context.sequence,
    tier: action.tier,
    status: 'recovered',
    startedAtMs: action.startedAtMs,
    detectedAtMs: nowMs,
    durationMs: action.durationMs,
    blockingCall: null,
  });
  context.observations = appendBoundedObservation(context.observations, record);
  persistObservations(context.config.storeFilePath, context.observations);
  const message: WatchdogToMainMessage = { kind: 'stall-recovered', observation: record };
  context.port.postMessage(message);
}

function shutdownWorker(context: WorkerContext): void {
  if (context.isStopped) return;
  context.isStopped = true;
  if (context.checkTimer !== null) clearInterval(context.checkTimer);
  context.checkTimer = null;
  context.activeCapture?.disconnect();
  if (context.activeObservationId !== null) {
    const nowMs = clock.nowMs();
    updateObservation(context, context.activeObservationId, (current) => transitionObservation(current, 'ended-by-shutdown', {
      lastTickAtMs: nowMs,
      durationMs: Math.max(current.durationMs, Math.round(nowMs - current.startedAtMs)),
    }));
    context.activeObservationId = null;
  }
  context.port.close();
}

function runWatchdogWorker(config: WatchdogWorkerConfig, port: MessagePort): void {
  const context: WorkerContext = {
    config,
    port,
    slotBuffer: readSlotBuffer(),
    detector: createHangDetector(config, clock.nowMs(), monotonicNowMs()),
    observations: loadInitialObservations(config.storeFilePath),
    activeObservationId: null,
    activeCapture: null,
    sequence: 0,
    isStopped: false,
    checkTimer: null,
  };
  context.checkTimer = setInterval(() => handleWorkerTick(context), config.checkIntervalMs);
  port.on('message', (rawMessage: unknown) => {
    const parsed = MainToWatchdogMessage.safeParse(rawMessage);
    if (!parsed.success) return;
    if (parsed.data.kind === 'heartbeat') {
      handleWorkerHeartbeat(context);
      return;
    }
    shutdownWorker(context);
  });
  const readyMessage: WatchdogToMainMessage = { kind: 'ready' };
  port.postMessage(readyMessage);
}

if (!isMainThread && parentPort !== null && workerData !== undefined) {
  runWatchdogWorker(WatchdogWorkerConfig.parse(workerData), parentPort);
}

export type { WatchdogToMainMessage as WatchdogWorkerReport };
