import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import inspector from 'node:inspector';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker, getEnvironmentData, isMainThread, setEnvironmentData } from 'node:worker_threads';

import { errorMessage } from '../shared/text.ts';
import {
  BLOCKING_CALL_SLOT_BYTES,
  BLOCKING_CALL_SLOT_KEY,
  DEFAULT_CAPTURE_DEADLINE_MS,
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_HANG_THRESHOLD_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_STALL_THRESHOLD_MS,
  HANG_FAST_TICK_WINDOW_MS,
  HANG_SLOW_TICK_INTERVAL_MS,
  HangWatchdogStoreFile,
  WatchdogToMainMessage,
  createBlockingCallSlotWriter,
  formatStallLogSummary,
  takeUnreportedPreviousObservations,
} from './core/hang-watchdog-core.ts';
import type { BlockingCallSlotWriter, HangObservation, WatchdogWorkerConfig } from './core/hang-watchdog-core.ts';
import type { WatchdogWorkerReport } from './hang-watchdog-worker.ts';
import { loadJsonStateFileSync, writeJsonAtomicSync } from './json-file.ts';
import { createLaneLog } from './lanes/lane-log.ts';
import type { LaneLog, LaneLogger } from './lanes/lane-log.ts';
import { hangWatchdogWorkerPath } from './runtime-paths.ts';

const WATCHDOG_DISABLE_VALUES = new Set(['0', 'false', 'no', 'off']);
const WORKER_STOP_TIMEOUT_MS = 1000;
const WORKER_RESOURCE_LIMITS = { maxYoungGenerationSizeMb: 4, maxOldGenerationSizeMb: 32, codeRangeSizeMb: 16 };
const SYNC_FS_METHODS = [
  'accessSync', 'appendFileSync', 'chmodSync', 'closeSync', 'copyFileSync', 'cpSync',
  'existsSync', 'fstatSync', 'fsyncSync', 'ftruncateSync', 'linkSync', 'lstatSync',
  'mkdirSync', 'mkdtempSync', 'opendirSync', 'openSync', 'readdirSync', 'readFileSync',
  'readlinkSync', 'readSync', 'realpathSync', 'renameSync', 'rmdirSync', 'rmSync',
  'statSync', 'symlinkSync', 'truncateSync', 'unlinkSync', 'utimesSync', 'writeFileSync',
  'writeSync',
] as const;

type SyncFsCallable = (this: unknown, ...args: unknown[]) => unknown;
type SyncExecObserver = <Result>(command: string, run: () => Result) => Result;

interface HangWatchdogOptions {
  storeFilePath: string;
  packageRoot: string;
  env?: Record<string, string | undefined>;
  enabled?: boolean;
  workerPath?: string;
  heartbeatIntervalMs?: number;
  checkIntervalMs?: number;
  stallThresholdMs?: number;
  hangThresholdMs?: number;
  fastTickWindowMs?: number;
  slowTickIntervalMs?: number;
  captureDeadlineMs?: number;
  captureStack?: boolean;
  isDebuggerAttached?: () => boolean;
  registerSyncExecObserver?: (observer: SyncExecObserver | null) => void;
  onObservation?: (observation: HangObservation, context: { isPreviousRun: boolean }) => void;
  logger?: LaneLogger | null;
}

interface HangWatchdogHandle {
  stop(): Promise<void>;
  readonly ready: Promise<void>;
  readonly isActive: boolean;
}

let activeOwnerToken: symbol | null = null;
let activeSlotWriter: BlockingCallSlotWriter | null = null;
let activeSlotDepth = 0;
let isSyncFsAnnotated = false;

function isDisabledByEnv(env: Record<string, string | undefined>): boolean {
  const raw = (env.GLIMMERVOID_HANG_WATCHDOG ?? '').trim().toLowerCase();
  return WATCHDOG_DISABLE_VALUES.has(raw);
}

function enterBlockingCall(api: string, label: string): boolean {
  const writer = activeSlotWriter;
  if (writer === null) return false;
  const isOutermost = activeSlotDepth === 0;
  activeSlotDepth += 1;
  if (isOutermost) writer.publish(api, label, performance.timeOrigin + performance.now());
  return true;
}

function exitBlockingCall(): void {
  activeSlotDepth -= 1;
  if (activeSlotDepth === 0) activeSlotWriter?.clear();
}

function trackBlockingCall<Result>(api: string, label: string, run: () => Result): Result {
  if (!enterBlockingCall(api, label)) return run();
  try {
    return run();
  } finally {
    exitBlockingCall();
  }
}

function fsArgumentLabel(firstArgument: unknown): string {
  if (typeof firstArgument === 'string') return firstArgument;
  if (typeof firstArgument === 'number') return 'fd';
  return 'path';
}

function wrapSyncFsMethod(api: string, original: SyncFsCallable): SyncFsCallable {
  return function wrappedSyncFs(this: unknown, ...args: unknown[]): unknown {
    if (!enterBlockingCall(api, fsArgumentLabel(args[0]))) return original.apply(this, args);
    try {
      return original.apply(this, args);
    } finally {
      exitBlockingCall();
    }
  };
}

function definePropertyOn(target: object, propertyName: string, value: unknown): void {
  Object.defineProperty(target, propertyName, { configurable: true, enumerable: true, writable: true, value });
}

function annotateSyncFsOnMainThread(): void {
  if (!isMainThread || isSyncFsAnnotated) return;
  isSyncFsAnnotated = true;
  for (const methodName of SYNC_FS_METHODS) {
    const original: unknown = Object.getOwnPropertyDescriptor(fs, methodName)?.value;
    if (typeof original !== 'function') continue;
    const wrapped = wrapSyncFsMethod(`fs.${methodName}`, original as SyncFsCallable);
    Object.assign(wrapped, original);
    const nativeVariant: unknown = Object.getOwnPropertyDescriptor(original, 'native')?.value;
    if (typeof nativeVariant === 'function') {
      definePropertyOn(wrapped, 'native', wrapSyncFsMethod(`fs.${methodName}.native`, nativeVariant as SyncFsCallable));
    }
    definePropertyOn(fs, methodName, wrapped);
  }
  syncBuiltinESMExports();
}

function claimBlockingCallSlot(ownerToken: symbol): void {
  if (!isMainThread) return;
  const existing = getEnvironmentData(BLOCKING_CALL_SLOT_KEY);
  const buffer = existing instanceof SharedArrayBuffer ? existing : new SharedArrayBuffer(BLOCKING_CALL_SLOT_BYTES);
  setEnvironmentData(BLOCKING_CALL_SLOT_KEY, buffer);
  activeOwnerToken = ownerToken;
  activeSlotWriter = createBlockingCallSlotWriter(buffer);
}

function releaseBlockingCallSlot(ownerToken: symbol, registerSyncExecObserver?: HangWatchdogOptions['registerSyncExecObserver']): void {
  if (activeOwnerToken !== ownerToken) return;
  activeOwnerToken = null;
  activeSlotWriter?.clear();
  activeSlotWriter = null;
  activeSlotDepth = 0;
  registerSyncExecObserver?.(null);
}

function reportPreviousUnrecoveredHangs({ storeFilePath, currentRunId, onReport }: {
  storeFilePath: string;
  currentRunId: string;
  onReport: (observation: HangObservation) => void;
}): void {
  const loaded = loadJsonStateFileSync({
    filePath: storeFilePath,
    parse: (raw) => {
      const parsed = HangWatchdogStoreFile.safeParse(raw);
      return parsed.success ? parsed.data : null;
    },
    quarantine: false,
    includeNotDir: false,
  });
  if (loaded.status !== 'loaded') return;
  const { unreported, remaining } = takeUnreportedPreviousObservations(loaded.value.observations, currentRunId);
  if (unreported.length === 0) return;
  for (const observation of unreported) onReport(observation);
  try {
    writeJsonAtomicSync(storeFilePath, { version: 1, observations: remaining }, { mkdir: true });
  } catch {
    return;
  }
}

function buildWorkerConfig(options: HangWatchdogOptions, runId: string): WatchdogWorkerConfig {
  return {
    runId,
    parentPid: process.pid,
    storeFilePath: options.storeFilePath,
    packageRoot: options.packageRoot,
    checkIntervalMs: options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS,
    stallThresholdMs: options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
    hangThresholdMs: options.hangThresholdMs ?? DEFAULT_HANG_THRESHOLD_MS,
    fastTickWindowMs: options.fastTickWindowMs ?? HANG_FAST_TICK_WINDOW_MS,
    slowTickIntervalMs: options.slowTickIntervalMs ?? HANG_SLOW_TICK_INTERVAL_MS,
    captureDeadlineMs: options.captureDeadlineMs ?? DEFAULT_CAPTURE_DEADLINE_MS,
    captureStack: options.captureStack ?? true,
  };
}

function inactiveWatchdogHandle(): HangWatchdogHandle {
  return { stop: () => Promise.resolve(), ready: Promise.resolve(), isActive: false };
}

function postWorkerMessage(worker: Worker, message: { kind: 'heartbeat' | 'shutdown' }): boolean {
  try {
    worker.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

function stopWorkerWithBound(worker: Worker, exited: Promise<void>, laneLog: LaneLog): Promise<void> {
  worker.ref();
  if (!postWorkerMessage(worker, { kind: 'shutdown' })) {
    worker.unref();
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      worker.terminate()
        .catch((error: unknown) => {
          laneLog.warn('watchdog worker terminate failed', { reason: errorMessage(error) });
        })
        .finally(resolve);
    }, WORKER_STOP_TIMEOUT_MS);
    exited.then(() => {
      clearTimeout(timeout);
      resolve();
    }, () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

function bindWatchdogWorker({ worker, ownerToken, options, laneLog, surfaceObservation }: {
  worker: Worker;
  ownerToken: symbol;
  options: HangWatchdogOptions;
  laneLog: LaneLog;
  surfaceObservation: (observation: HangObservation, isPreviousRun: boolean) => void;
}): HangWatchdogHandle {
  let lifecycleState: 'running' | 'stopped' = 'running';
  let stopPromise: Promise<void> | null = null;
  let resolveExit: (() => void) | null = null;
  let resolveReady: (() => void) | null = null;
  const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });

  const heartbeatTimer = setInterval(function sendWatchdogHeartbeat() {
    if (lifecycleState === 'running') postWorkerMessage(worker, { kind: 'heartbeat' });
  }, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  function markStopped(): void {
    if (lifecycleState === 'stopped') return;
    lifecycleState = 'stopped';
    clearInterval(heartbeatTimer);
    releaseBlockingCallSlot(ownerToken, options.registerSyncExecObserver);
  }

  function handleWorkerReport(report: WatchdogWorkerReport): void {
    if (report.kind === 'ready') {
      if (lifecycleState === 'running') postWorkerMessage(worker, { kind: 'heartbeat' });
      resolveReady?.();
      return;
    }
    surfaceObservation(report.observation, false);
  }

  worker.on('message', (rawMessage: unknown) => {
    const parsed = WatchdogToMainMessage.safeParse(rawMessage);
    if (parsed.success) handleWorkerReport(parsed.data);
  });
  worker.on('error', (error: unknown) => {
    laneLog.warn('watchdog worker failed', { reason: errorMessage(error) });
    markStopped();
    resolveReady?.();
  });
  worker.once('exit', () => {
    markStopped();
    resolveReady?.();
    resolveExit?.();
  });
  worker.unref();

  function stop(): Promise<void> {
    if (stopPromise !== null) return stopPromise;
    markStopped();
    stopPromise = stopWorkerWithBound(worker, exited, laneLog);
    return stopPromise;
  }

  return { stop, ready, get isActive() { return lifecycleState === 'running'; } };
}

function startHangWatchdog(options: HangWatchdogOptions): HangWatchdogHandle {
  const env = options.env ?? process.env;
  const isDebuggerAttached = options.isDebuggerAttached ?? (() => inspector.url() !== undefined);
  if (options.enabled === false || isDisabledByEnv(env) || isDebuggerAttached()) {
    return inactiveWatchdogHandle();
  }
  const laneLog = createLaneLog({ prefix: '[hang-watchdog]', logger: options.logger });
  const runId = randomUUID();
  const ownerToken = Symbol('hang-watchdog');

  function surfaceObservation(observation: HangObservation, isPreviousRun: boolean): void {
    const summary = formatStallLogSummary(observation, { isPreviousRun });
    laneLog.warn(summary.message, summary.fields);
    options.onObservation?.(observation, { isPreviousRun });
  }

  reportPreviousUnrecoveredHangs({
    storeFilePath: options.storeFilePath,
    currentRunId: runId,
    onReport: (observation) => surfaceObservation(observation, true),
  });

  claimBlockingCallSlot(ownerToken);
  annotateSyncFsOnMainThread();
  options.registerSyncExecObserver?.(function wrappedSyncExec(command, run) {
    const commandName = path.basename(command).replace(/[^A-Za-z0-9_.-]/g, '') || 'command';
    return trackBlockingCall(`child_process.execFileSync:${commandName}`, commandName, run);
  });

  let worker: Worker;
  try {
    worker = new Worker(options.workerPath ?? hangWatchdogWorkerPath, {
      workerData: buildWorkerConfig(options, runId),
      resourceLimits: WORKER_RESOURCE_LIMITS,
    });
  } catch (error) {
    laneLog.warn('failed to start watchdog worker', { reason: errorMessage(error) });
    releaseBlockingCallSlot(ownerToken, options.registerSyncExecObserver);
    return inactiveWatchdogHandle();
  }
  return bindWatchdogWorker({ worker, ownerToken, options, laneLog, surfaceObservation });
}

export { startHangWatchdog };
export type { SyncExecObserver };
