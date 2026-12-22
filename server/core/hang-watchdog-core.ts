import { z } from 'zod';

import { BLOCKING_CALL_API_PATTERN, ExceptionFrame, MAX_EXCEPTION_FRAMES, MAX_TEXT_LENGTH } from '../../shared/contracts/telemetry.ts';
import type { TelemetryEventProperties } from '../../shared/contracts/telemetry.ts';
import { isInApp, scrubLocalPath } from './telemetry-core.ts';

const BLOCKING_CALL_SLOT_KEY = 'glimmervoid.hang-watchdog.blocking-call.v1';
const BLOCKING_CALL_SLOT_BYTES = 256;
const SLOT_SEQUENCE_INDEX = 0;
const SLOT_STARTED_AT_OFFSET = 8;
const SLOT_API_OFFSET = 16;
const SLOT_API_BYTES = 64;
const SLOT_LABEL_OFFSET = 80;
const SLOT_LABEL_BYTES = 176;
const SLOT_READ_ATTEMPTS = 4;

const DEFAULT_HEARTBEAT_INTERVAL_MS = 1000;
const DEFAULT_CHECK_INTERVAL_MS = 1000;
const DEFAULT_STALL_THRESHOLD_MS = 3000;
const DEFAULT_HANG_THRESHOLD_MS = 10_000;
const HANG_FAST_TICK_WINDOW_MS = 60_000;
const HANG_SLOW_TICK_INTERVAL_MS = 30_000;
const DEFAULT_CAPTURE_DEADLINE_MS = 1500;
const MAX_PERSISTED_OBSERVATIONS = 16;
const MAX_STALL_STACK_FRAMES = Math.min(16, MAX_EXCEPTION_FRAMES);
const SLEEP_GAP_MULTIPLIER = 3;
const MAX_LOCAL_LABEL_CHARS = 96;

const nonNegativeInt = z.number().int().nonnegative();
const positiveInt = z.number().int().positive();

const HangTier = z.enum(['stall', 'hang']);
type HangTier = z.infer<typeof HangTier>;

const HangObservationStatus = z.enum([
  'active',
  'recovered',
  'ended-by-sleep',
  'ended-by-shutdown',
  'reported-unrecovered',
]);
type HangObservationStatus = z.infer<typeof HangObservationStatus>;

const HangBlockingCallRecord = z.strictObject({
  api: z.string().min(1).max(64),
  label: z.string().max(176),
  ageMs: nonNegativeInt,
});
type HangBlockingCallRecord = z.infer<typeof HangBlockingCallRecord>;

const HangObservation = z.strictObject({
  id: z.string().min(1),
  runId: z.string().min(1),
  pid: positiveInt,
  tier: HangTier,
  status: HangObservationStatus,
  startedAtMs: nonNegativeInt,
  detectedAtMs: nonNegativeInt,
  lastTickAtMs: nonNegativeInt,
  durationMs: nonNegativeInt,
  recoveredAtMs: nonNegativeInt.nullable(),
  blockingCall: HangBlockingCallRecord.nullable(),
  stackFrames: z.array(ExceptionFrame).max(MAX_STALL_STACK_FRAMES),
  sampleCount: nonNegativeInt,
});
type HangObservation = z.infer<typeof HangObservation>;

const HangWatchdogStoreFile = z.strictObject({
  version: z.literal(1),
  observations: z.array(HangObservation).max(MAX_PERSISTED_OBSERVATIONS),
});

const WatchdogWorkerConfig = z.strictObject({
  runId: z.string().min(1),
  parentPid: positiveInt,
  storeFilePath: z.string().min(1),
  packageRoot: z.string().min(1),
  checkIntervalMs: positiveInt,
  stallThresholdMs: positiveInt,
  hangThresholdMs: positiveInt,
  fastTickWindowMs: positiveInt,
  slowTickIntervalMs: positiveInt,
  captureDeadlineMs: positiveInt,
  captureStack: z.boolean(),
});
type WatchdogWorkerConfig = z.infer<typeof WatchdogWorkerConfig>;

const MainToWatchdogMessage = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('heartbeat') }),
  z.strictObject({ kind: z.literal('shutdown') }),
]);

const WatchdogToMainMessage = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ready') }),
  z.strictObject({ kind: z.literal('stall-recovered'), observation: HangObservation }),
]);
type WatchdogToMainMessage = z.infer<typeof WatchdogToMainMessage>;

interface BlockingCallSlotWriter {
  publish(api: string, label: string, startedAtMs: number): void;
  clear(): void;
}

function writeAsciiField(bytes: Uint8Array, offset: number, size: number, text: string, shouldKeepTail: boolean): void {
  const length = Math.min(text.length, size - 1);
  const start = shouldKeepTail ? text.length - length : 0;
  for (let index = 0; index < length; index += 1) {
    const code = text.charCodeAt(start + index);
    bytes[offset + index] = code >= 0x20 && code <= 0x7e ? code : 0x3f;
  }
  bytes[offset + length] = 0;
}

function readAsciiField(view: DataView, offset: number, size: number): string {
  let text = '';
  for (let index = 0; index < size; index += 1) {
    const code = view.getUint8(offset + index);
    if (code === 0) break;
    text += String.fromCharCode(code);
  }
  return text;
}

function createBlockingCallSlotWriter(buffer: SharedArrayBuffer): BlockingCallSlotWriter {
  const sequence = new Int32Array(buffer, 0, 1);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let writeSequence = 0;

  function publish(api: string, label: string, startedAtMs: number): void {
    writeSequence += 1;
    Atomics.store(sequence, SLOT_SEQUENCE_INDEX, writeSequence);
    view.setFloat64(SLOT_STARTED_AT_OFFSET, startedAtMs, true);
    writeAsciiField(bytes, SLOT_API_OFFSET, SLOT_API_BYTES, api, false);
    writeAsciiField(bytes, SLOT_LABEL_OFFSET, SLOT_LABEL_BYTES, label, true);
    writeSequence += 1;
    Atomics.store(sequence, SLOT_SEQUENCE_INDEX, writeSequence);
  }

  function clear(): void {
    writeSequence += 1;
    Atomics.store(sequence, SLOT_SEQUENCE_INDEX, writeSequence);
    view.setFloat64(SLOT_STARTED_AT_OFFSET, 0, true);
    bytes[SLOT_API_OFFSET] = 0;
    bytes[SLOT_LABEL_OFFSET] = 0;
    writeSequence += 1;
    Atomics.store(sequence, SLOT_SEQUENCE_INDEX, writeSequence);
  }

  return { publish, clear };
}

function readBlockingCallFromBuffer(buffer: SharedArrayBuffer, nowMonotonicMs: number): HangBlockingCallRecord | null {
  if (buffer.byteLength < BLOCKING_CALL_SLOT_BYTES) return null;
  const sequence = new Int32Array(buffer, 0, 1);
  const view = new DataView(buffer);
  for (let attempt = 0; attempt < SLOT_READ_ATTEMPTS; attempt += 1) {
    const before = Atomics.load(sequence, SLOT_SEQUENCE_INDEX);
    if ((before & 1) !== 0) continue;
    const startedAtMs = view.getFloat64(SLOT_STARTED_AT_OFFSET, true);
    const api = readAsciiField(view, SLOT_API_OFFSET, SLOT_API_BYTES);
    const label = readAsciiField(view, SLOT_LABEL_OFFSET, SLOT_LABEL_BYTES);
    if (Atomics.load(sequence, SLOT_SEQUENCE_INDEX) !== before) continue;
    if (startedAtMs <= 0 || api === '') return null;
    return { api, label, ageMs: Math.max(0, Math.round(nowMonotonicMs - startedAtMs)) };
  }
  return null;
}

interface HangDetectorConfig {
  checkIntervalMs: number;
  stallThresholdMs: number;
  hangThresholdMs: number;
  fastTickWindowMs: number;
  slowTickIntervalMs: number;
}

type DetectorPhase = 'healthy' | 'healthy-after-wake' | 'stalled' | 'hung';

interface HangDetectorState {
  phase: DetectorPhase;
  lastHeartbeatAtMs: number;
  lastTickAtMs: number;
  lastTickMonotonicMs: number | null;
  activeStartedAtMs: number;
  hangEnteredAtMs: number;
  lastHangStampAtMs: number;
}

type DetectorAction =
  | { kind: 'none' }
  | { kind: 'sleep-gap'; gapMs: number }
  | { kind: 'ended-by-sleep'; gapMs: number }
  | { kind: 'stall-detected'; startedAtMs: number; durationMs: number }
  | { kind: 'hang-detected'; startedAtMs: number; durationMs: number }
  | { kind: 'escalated-to-hang'; durationMs: number }
  | { kind: 'stall-tick'; durationMs: number }
  | { kind: 'hang-tick'; durationMs: number }
  | { kind: 'recovered'; tier: HangTier; durationMs: number }
  | { kind: 'missed-stall'; tier: HangTier; startedAtMs: number; durationMs: number };

function shouldStampHangTick({ nowMs, hangStartedAtMs, lastStampedAtMs, fastTickWindowMs, slowTickIntervalMs }: {
  nowMs: number;
  hangStartedAtMs: number;
  lastStampedAtMs: number;
  fastTickWindowMs: number;
  slowTickIntervalMs: number;
}): boolean {
  if (nowMs <= lastStampedAtMs) return false;
  if (nowMs - hangStartedAtMs < fastTickWindowMs) return true;
  return nowMs - lastStampedAtMs >= slowTickIntervalMs;
}

function isSleepGapObserved(wallGapMs: number, sleepGapMs: number, lastTickMonotonicMs: number | null, monotonicMs: number | null): boolean {
  if (wallGapMs <= sleepGapMs) return false;
  if (lastTickMonotonicMs !== null && monotonicMs !== null) {
    return wallGapMs - (monotonicMs - lastTickMonotonicMs) > sleepGapMs / 2;
  }
  return true;
}

function isDetectorStalledOrHung(phase: DetectorPhase): boolean {
  return phase === 'stalled' || phase === 'hung';
}

function resetDetectorActive(state: HangDetectorState, nextPhase: 'healthy' | 'healthy-after-wake'): void {
  state.phase = nextPhase;
  state.activeStartedAtMs = 0;
  state.hangEnteredAtMs = 0;
  state.lastHangStampAtMs = 0;
}

function stepDetectorOnHeartbeat(state: HangDetectorState, config: HangDetectorConfig, nowMs: number, monotonicMs: number | null): DetectorAction {
  const sleepGapMs = config.checkIntervalMs * SLEEP_GAP_MULTIPLIER;
  const silentMs = Math.max(0, nowMs - state.lastHeartbeatAtMs);
  const tickGapMs = Math.max(0, nowMs - state.lastTickAtMs);
  const isSleep = isSleepGapObserved(tickGapMs, sleepGapMs, state.lastTickMonotonicMs, monotonicMs);
  if (isDetectorStalledOrHung(state.phase) && isSleep) {
    resetDetectorActive(state, 'healthy');
    state.lastTickAtMs = nowMs;
    state.lastTickMonotonicMs = monotonicMs;
    state.lastHeartbeatAtMs = nowMs;
    return { kind: 'ended-by-sleep', gapMs: tickGapMs };
  }
  if (isDetectorStalledOrHung(state.phase)) {
    const durationMs = Math.max(0, nowMs - state.activeStartedAtMs);
    const tier: HangTier = state.phase === 'hung' || durationMs >= config.hangThresholdMs ? 'hang' : 'stall';
    resetDetectorActive(state, 'healthy');
    state.lastHeartbeatAtMs = nowMs;
    return { kind: 'recovered', tier, durationMs };
  }
  const previousHeartbeatAtMs = state.lastHeartbeatAtMs;
  state.lastHeartbeatAtMs = nowMs;
  if (isSleep) {
    state.phase = 'healthy-after-wake';
    return { kind: 'none' };
  }
  if (silentMs >= config.stallThresholdMs) {
    return { kind: 'missed-stall', tier: silentMs >= config.hangThresholdMs ? 'hang' : 'stall', startedAtMs: previousHeartbeatAtMs, durationMs: silentMs };
  }
  return { kind: 'none' };
}

function stepDetectorHealthyTick(state: HangDetectorState, config: HangDetectorConfig, nowMs: number, unresponsiveMs: number): DetectorAction {
  state.phase = 'healthy';
  if (unresponsiveMs >= config.hangThresholdMs) {
    state.phase = 'hung';
    state.activeStartedAtMs = state.lastHeartbeatAtMs;
    state.hangEnteredAtMs = nowMs;
    state.lastHangStampAtMs = nowMs;
    return { kind: 'hang-detected', startedAtMs: state.activeStartedAtMs, durationMs: unresponsiveMs };
  }
  if (unresponsiveMs >= config.stallThresholdMs) {
    state.phase = 'stalled';
    state.activeStartedAtMs = state.lastHeartbeatAtMs;
    return { kind: 'stall-detected', startedAtMs: state.activeStartedAtMs, durationMs: unresponsiveMs };
  }
  return { kind: 'none' };
}

function stepDetectorOnTick(state: HangDetectorState, config: HangDetectorConfig, nowMs: number, monotonicMs: number | null): DetectorAction {
  const sleepGapMs = config.checkIntervalMs * SLEEP_GAP_MULTIPLIER;
  const tickGapMs = Math.max(0, nowMs - state.lastTickAtMs);
  const isSleep = isSleepGapObserved(tickGapMs, sleepGapMs, state.lastTickMonotonicMs, monotonicMs);
  state.lastTickAtMs = nowMs;
  state.lastTickMonotonicMs = monotonicMs;
  if (isSleep) {
    if (isDetectorStalledOrHung(state.phase)) {
      resetDetectorActive(state, 'healthy');
      state.lastHeartbeatAtMs = nowMs;
      return { kind: 'ended-by-sleep', gapMs: tickGapMs };
    }
    if (!(state.phase === 'healthy-after-wake' && nowMs - state.lastHeartbeatAtMs <= sleepGapMs)) state.lastHeartbeatAtMs = nowMs;
    state.phase = 'healthy';
    return { kind: 'sleep-gap', gapMs: tickGapMs };
  }
  const unresponsiveMs = Math.max(0, nowMs - state.lastHeartbeatAtMs);
  if (!isDetectorStalledOrHung(state.phase)) return stepDetectorHealthyTick(state, config, nowMs, unresponsiveMs);
  if (state.phase === 'stalled') {
    if (unresponsiveMs >= config.hangThresholdMs) {
      state.phase = 'hung';
      state.hangEnteredAtMs = nowMs;
      state.lastHangStampAtMs = nowMs;
      return { kind: 'escalated-to-hang', durationMs: unresponsiveMs };
    }
    return { kind: 'stall-tick', durationMs: unresponsiveMs };
  }
  const shouldStamp = shouldStampHangTick({
    nowMs,
    hangStartedAtMs: state.hangEnteredAtMs,
    lastStampedAtMs: state.lastHangStampAtMs,
    fastTickWindowMs: config.fastTickWindowMs,
    slowTickIntervalMs: config.slowTickIntervalMs,
  });
  if (!shouldStamp) return { kind: 'none' };
  state.lastHangStampAtMs = nowMs;
  return { kind: 'hang-tick', durationMs: unresponsiveMs };
}

function createHangDetector(config: HangDetectorConfig, initialNowMs: number, initialMonotonicMs: number | null) {
  const state: HangDetectorState = {
    phase: 'healthy',
    lastHeartbeatAtMs: initialNowMs,
    lastTickAtMs: initialNowMs,
    lastTickMonotonicMs: initialMonotonicMs,
    activeStartedAtMs: 0,
    hangEnteredAtMs: 0,
    lastHangStampAtMs: 0,
  };
  return {
    onHeartbeat: (nowMs: number, monotonicMs: number | null) => stepDetectorOnHeartbeat(state, config, nowMs, monotonicMs),
    onTick: (nowMs: number, monotonicMs: number | null) => stepDetectorOnTick(state, config, nowMs, monotonicMs),
  };
}

interface RuntimeCallFrameLike {
  functionName: string;
  scriptId?: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

interface RuntimeExceptionDetailsLike {
  scriptId?: string;
  stackTrace?: { callFrames?: readonly RuntimeCallFrameLike[] };
}

const WATCHDOG_WRAPPER_FUNCTIONS = new Set(['trackBlockingCall', 'wrappedSyncFs', 'wrappedSyncExec']);
const POST_RECOVERY_HEARTBEAT_FUNCTION = 'sendWatchdogHeartbeat';

function isExecFileSyncShim(functionName: string, scrubbedFilename: string): boolean {
  if (functionName !== 'execFileSync') return false;
  return scrubbedFilename === 'server/child-process-safe.ts' || scrubbedFilename.includes('child-process-safe');
}

function isWatchdogWrapper(functionName: string, scrubbedFilename: string): boolean {
  return WATCHDOG_WRAPPER_FUNCTIONS.has(functionName) || isExecFileSyncShim(functionName, scrubbedFilename);
}

function isSyntheticEvalFrame(frame: RuntimeCallFrameLike, index: number, evalScriptId: string | undefined): boolean {
  return index === 0 && frame.url === '' && (evalScriptId === undefined || frame.scriptId === evalScriptId);
}

function toExceptionFrame(callFrame: RuntimeCallFrameLike, packageRoot: string): ExceptionFrame {
  const rawUrl = callFrame.url || '<anonymous>';
  return {
    platform: 'node:javascript',
    function: (callFrame.functionName || '?').slice(0, MAX_TEXT_LENGTH),
    filename: scrubLocalPath(rawUrl, packageRoot).slice(0, MAX_TEXT_LENGTH),
    lineno: Math.max(0, callFrame.lineNumber + 1),
    colno: Math.max(0, callFrame.columnNumber + 1),
    in_app: isInApp(rawUrl, packageRoot),
  };
}

function findCallerStartIndex(rawFrames: readonly RuntimeCallFrameLike[], evalScriptId: string | undefined, packageRoot: string): number | null {
  let outermostWrapperIndex = -1;
  for (let index = 0; index < rawFrames.length; index += 1) {
    const callFrame = rawFrames[index];
    if (isSyntheticEvalFrame(callFrame, index, evalScriptId)) continue;
    if (callFrame.functionName === POST_RECOVERY_HEARTBEAT_FUNCTION) return null;
    const scrubbedFilename = scrubLocalPath(callFrame.url || '<anonymous>', packageRoot);
    if (isWatchdogWrapper(callFrame.functionName, scrubbedFilename)) outermostWrapperIndex = index;
  }
  return outermostWrapperIndex >= 0 ? outermostWrapperIndex + 1 : 0;
}

function extractRuntimeStackFrames(exceptionDetails: RuntimeExceptionDetailsLike | undefined, packageRoot: string): ExceptionFrame[] {
  const rawFrames = exceptionDetails?.stackTrace?.callFrames ?? [];
  const evalScriptId = exceptionDetails?.scriptId;
  const startIndex = findCallerStartIndex(rawFrames, evalScriptId, packageRoot);
  if (startIndex === null) return [];
  const frames: ExceptionFrame[] = [];
  for (let index = startIndex; index < rawFrames.length && frames.length < MAX_STALL_STACK_FRAMES; index += 1) {
    const callFrame = rawFrames[index];
    if (isSyntheticEvalFrame(callFrame, index, evalScriptId)) continue;
    frames.push(toExceptionFrame(callFrame, packageRoot));
  }
  return frames;
}

function sanitizeBlockingCallApi(rawApi: string): string | null {
  const trimmed = rawApi.trim();
  return BLOCKING_CALL_API_PATTERN.test(trimmed) ? trimmed : null;
}

function sanitizeLocalLabel(rawLabel: string): string {
  const forward = rawLabel.replaceAll('\\', '/').trim();
  return forward === '' ? '' : forward.slice(forward.lastIndexOf('/') + 1).slice(0, MAX_LOCAL_LABEL_CHARS);
}

function topFrameOf(frames: readonly ExceptionFrame[]): ExceptionFrame | null {
  let outermostWrapperIndex = -1;
  for (let index = 0; index < frames.length; index += 1) {
    if (isWatchdogWrapper(frames[index].function, frames[index].filename)) outermostWrapperIndex = index;
  }
  const callers = outermostWrapperIndex >= 0 ? frames.slice(outermostWrapperIndex + 1) : frames;
  const visible = callers.length > 0 ? callers : frames.filter((frame) => !isWatchdogWrapper(frame.function, frame.filename));
  return visible.find((frame) => frame.in_app) ?? visible[0] ?? null;
}

function buildStallTelemetryProperties(observation: HangObservation): TelemetryEventProperties<'server_event_loop_stall'> {
  const blockingCallApi = observation.blockingCall ? sanitizeBlockingCallApi(observation.blockingCall.api) : null;
  const topFrame = topFrameOf(observation.stackFrames);
  return {
    tier: observation.tier,
    duration_ms: Math.max(0, Math.round(observation.durationMs)),
    recovered: observation.status === 'recovered',
    ...(blockingCallApi ? { blocking_call: blockingCallApi } : {}),
    ...(topFrame ? { top_frame_function: topFrame.function, top_frame_file: topFrame.filename, top_frame_line: topFrame.lineno } : {}),
    ...(observation.stackFrames.length > 0 ? { frames: observation.stackFrames.slice(0, MAX_STALL_STACK_FRAMES) } : {}),
  };
}

function formatStallLogSummary(observation: HangObservation, { isPreviousRun }: { isPreviousRun: boolean }): { message: string; fields: Record<string, string | number | boolean> } {
  const topFrame = topFrameOf(observation.stackFrames);
  const blockingApi = observation.blockingCall ? sanitizeBlockingCallApi(observation.blockingCall.api) : null;
  const blockingLabel = observation.blockingCall ? sanitizeLocalLabel(observation.blockingCall.label) : '';
  const message = isPreviousRun ? 'unrecovered main-thread freeze from previous server run' : 'main-thread event loop stall recovered';
  return {
    message,
    fields: {
      tier: observation.tier,
      durationMs: Math.round(observation.durationMs),
      recovered: observation.status === 'recovered',
      ...(blockingApi ? { blockingCall: blockingLabel ? `${blockingApi}(${blockingLabel})` : blockingApi } : {}),
      ...(topFrame ? { topFrame: `${topFrame.function}@${topFrame.filename}:${topFrame.lineno}` } : {}),
      ...(observation.sampleCount > 0 ? { samples: observation.sampleCount } : {}),
    },
  };
}

function appendBoundedObservation(observations: readonly HangObservation[], next: HangObservation): HangObservation[] {
  const combined = [...observations, next];
  return combined.length <= MAX_PERSISTED_OBSERVATIONS ? combined : combined.slice(combined.length - MAX_PERSISTED_OBSERVATIONS);
}

function transitionObservation(
  observation: HangObservation,
  status: HangObservationStatus,
  patch: Partial<Omit<HangObservation, 'status'>> = {},
): HangObservation {
  return {
    ...observation,
    ...patch,
    status,
    recoveredAtMs: status === 'recovered' ? (patch.recoveredAtMs ?? observation.recoveredAtMs) : null,
  };
}

function updateObservationById(observations: readonly HangObservation[], id: string, update: (current: HangObservation) => HangObservation): HangObservation[] {
  return observations.map((observation) => (observation.id === id ? update(observation) : observation));
}

function takeUnreportedPreviousObservations(observations: readonly HangObservation[], currentRunId: string): { unreported: HangObservation[]; remaining: HangObservation[] } {
  const unreported: HangObservation[] = [];
  const remaining = observations.map((observation) => {
    if (observation.runId === currentRunId || observation.status !== 'active') return observation;
    const finalized = transitionObservation(observation, 'reported-unrecovered');
    unreported.push(finalized);
    return finalized;
  });
  return { unreported, remaining };
}

export {
  BLOCKING_CALL_SLOT_BYTES, BLOCKING_CALL_SLOT_KEY, DEFAULT_CAPTURE_DEADLINE_MS,
  DEFAULT_CHECK_INTERVAL_MS, DEFAULT_HANG_THRESHOLD_MS, DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_STALL_THRESHOLD_MS, HANG_FAST_TICK_WINDOW_MS, HANG_SLOW_TICK_INTERVAL_MS, HangObservation,
  HangWatchdogStoreFile, MainToWatchdogMessage, WatchdogToMainMessage, WatchdogWorkerConfig,
  appendBoundedObservation, buildStallTelemetryProperties, createBlockingCallSlotWriter, createHangDetector,
  extractRuntimeStackFrames, formatStallLogSummary, readBlockingCallFromBuffer, shouldStampHangTick,
  takeUnreportedPreviousObservations, transitionObservation, updateObservationById,
};
export type { BlockingCallSlotWriter };
