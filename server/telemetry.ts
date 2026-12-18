import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

import type { ClientErrorReport } from '../shared/contracts/control-messages.ts';
import { PendingCrashReport, TELEMETRY_EVENT_SCHEMAS, TelemetryState } from '../shared/contracts/telemetry.ts';
import type { ExceptionProperties, SetupSnapshot, TelemetryEventName, TelemetryEventProperties, WatcherRollup } from '../shared/contracts/telemetry.ts';
import {
  buildAiGenerationEvents, buildBrowserExceptionProperties, buildExceptionProperties,
  buildPersonProperties, decideRemoteTelemetryState, decideTelemetryConsent, exceptionFingerprint, POSTHOG_INGEST_HOST_ENV, isIngestOverrideIgnored, nodeMajorVersion, resolveProjectToken,
  telemetryBatchUrl, telemetryFlagsUrl,
} from './core/telemetry-core.ts';
import type { RemoteTelemetryState, TelemetryConfig, TelemetryEnvironment } from './core/telemetry-core.ts';
import { mergeGenerationRollups } from './usage/core/usage-entry-core.ts';
import type { UsageGenerationRollupRow } from './usage/core/usage-entry-core.ts';
import { createJsonStateStore, loadJsonStateFile, writeJsonAtomic, writeJsonAtomicSync } from './json-file.ts';
import { createLaneLog } from './lanes/lane-log.ts';
import type { LaneLogger } from './lanes/lane-log.ts';
import { createCoalescedTimer } from '../shared/coalesce-timer.ts';
import { clock } from '../shared/clock.ts';

const MAX_QUEUED_EVENTS = 500;
const FLUSH_AT_EVENT_COUNT = 20;
const FLUSH_INTERVAL_MS = 60_000;
const AI_GENERATION_SEND_INTERVAL_MS = 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 5000;
const STOP_SEND_TIMEOUT_MS = 2500;
const STOP_SETUP_SNAPSHOT_WAIT_MS = 400;
const ACTIVE_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REMOTE_SWITCH_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_REPORTED_EXCEPTION_FINGERPRINTS = 256;
const CRASH_MONITOR_EVENT = 'uncaughtExceptionMonitor';
const PERSON_PROPERTY_EVENTS: ReadonlySet<TelemetryEventName> = new Set(['app_started', 'app_active']);

interface QueuedEvent {
  event: TelemetryEventName;
  timestamp: string;
  properties: Record<string, unknown>;
  uuid?: string;
}

interface CrashEventSource {
  on(event: typeof CRASH_MONITOR_EVENT, listener: (error: unknown) => void): unknown;
  off(event: typeof CRASH_MONITOR_EVENT, listener: (error: unknown) => void): unknown;
}

function watcherRollupProperties(watcherRollup: WatcherRollup | undefined): Partial<TelemetryEventProperties<'app_active'>> {
  if (watcherRollup === undefined) return {};
  return {
    watcher_probe_count: watcherRollup.probeCount,
    watcher_covered_probe_count: watcherRollup.coveredProbeCount,
    watcher_nudge_count: watcherRollup.nudgeCount,
  };
}

interface TelemetryOptions {
  config: TelemetryConfig;
  env: TelemetryEnvironment;
  fetchFn?: typeof fetch;
  stateFilePath: string | null;
  pendingCrashFilePath?: string | null;
  packageRoot: string;
  version: string;
  installFlavor: string;
  isBundled: boolean;
  isDevInstall: boolean;
  releaseId?: string | null;
  platform?: string;
  nodeVersion?: string;
  getActiveSessionCount?: () => number;
  takeWatcherRollup?: () => WatcherRollup;
  takeWorstLoopLagP99Ms?: () => number | null;
  readSetupSnapshot?: () => Promise<SetupSnapshot>;
  onInstallIdChange?: () => void;
  logger?: LaneLogger | null;
  now?: () => Date;
}

interface Telemetry {
  capture<EventName extends TelemetryEventName>(event: EventName, properties: TelemetryEventProperties<EventName>): void;
  captureConfirmed<EventName extends TelemetryEventName>(event: EventName, properties: TelemetryEventProperties<EventName>, eventId: string): Promise<boolean>;
  captureException(error: unknown, options: { handled: boolean }): void;
  captureClientError(report: ClientErrorReport): void;
  recordFatalCrash(error: unknown): void;
  watchForCrashes(source?: CrashEventSource): void;
  sendPendingCrash(): Promise<void>;
  captureAiGenerations(rows: readonly UsageGenerationRollupRow[]): Promise<void>;
  checkRemoteSwitch(): Promise<void>;
  startRemoteSwitchChecks(): void;
  flush(): Promise<void>;
  stop(): Promise<void>;
  consumeFirstRunNotice(): Promise<boolean>;
  applyConfig(): void;
  isEnabled(): boolean;
  currentInstallId(): string | null;
  requestDataDeletion(): Promise<boolean>;
  linkOwner(workosUserId: string): void;
}

function createTelemetry(options: TelemetryOptions): Telemetry {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const now = options.now ?? (() => clock.now());
  const log = createLaneLog({ prefix: '[telemetry]', logger: options.logger });
  const baseProperties = {
    app_version: options.version,
    os_platform: options.platform ?? process.platform,
    node_major: nodeMajorVersion(options.nodeVersion ?? process.versions.node),
    install_flavor: options.installFlavor,
    is_bundled: options.isBundled,
    is_dev_install: options.isDevInstall,
    ...(options.releaseId ? { $release_id: options.releaseId } : {}),
    $lib: 'glimmervoid',
  };
  const firstSeen = { appVersion: options.version, osPlatform: baseProperties.os_platform, installFlavor: options.installFlavor };
  let queue: QueuedEvent[] = [];
  let state: TelemetryState | null = null;
  const flushTimer = createCoalescedTimer({ mode: 'leading', delayMs: FLUSH_INTERVAL_MS, run: () => { void flush(); } });
  const heldGenerationRowsByKey = new Map<string, UsageGenerationRollupRow>();
  const generationTimer = createCoalescedTimer({ mode: 'leading', delayMs: AI_GENERATION_SEND_INTERVAL_MS, run: () => { void sendHeldGenerations(); } });
  let inFlightFlush: Promise<void> | null = null;
  let isStopped = false;
  let remoteTelemetryState: RemoteTelemetryState = 'enabled';
  let wasLocalConsentGiven = isLocalConsentGiven();
  let remoteSwitchTimer: NodeJS.Timeout | null = null;
  let firstRemoteSwitchCheck: Promise<void> | null = null;
  let crashEventSource: CrashEventSource | null = null;
  const reportedExceptionFingerprints = new Set<string>();
  const pendingCrashFilePath = options.pendingCrashFilePath ?? null;

  const stateStore = createJsonStateStore<TelemetryState>({
    name: 'telemetry state',
    filePath: options.stateFilePath,
    parse: (raw) => {
      const parsed = TelemetryState.safeParse(raw);
      return parsed.success ? parsed.data : null;
    },
    adopt: (loaded) => {
      state = loaded;
      remoteTelemetryState = loaded?.remoteDisabled === true ? 'disabled' : 'enabled';
    },
    warn: (message, fields) => log.warnOnce(message, message, fields),
  });

  if (isIngestOverrideIgnored(options.env)) log.warnOnce('ingest-override-ignored', `${POSTHOG_INGEST_HOST_ENV} does not name a loopback address, so telemetry keeps going to PostHog`);

  const heartbeatTimer = setInterval(() => {
    const activeSessionCount = options.getActiveSessionCount?.() ?? 0;
    const watcherRollup = options.takeWatcherRollup?.();
    const worstLoopLagP99Ms = options.takeWorstLoopLagP99Ms?.() ?? null;
    const loopLagProperties = worstLoopLagP99Ms === null ? {} : { max_loop_lag_p99_ms: Math.round(worstLoopLagP99Ms) };
    capture('app_active', { active_session_count: activeSessionCount, ...watcherRollupProperties(watcherRollup), ...loopLagProperties });
  }, ACTIVE_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  function isLocalConsentGiven(): boolean {
    return decideTelemetryConsent(options.env, options.config).isEnabled;
  }

  function isCaptureAllowed(): boolean {
    return isLocalConsentGiven() && remoteTelemetryState === 'enabled';
  }

  function isEnabled(): boolean {
    return !isStopped && isCaptureAllowed();
  }

  async function persistState(nextState: TelemetryState): Promise<void> {
    state = nextState;
    await stateStore.write(nextState, () => JSON.stringify(nextState, null, 2));
  }

  async function ensureInstallState(): Promise<TelemetryState> {
    await stateStore.load();
    if (state) return state;
    const freshState = { installId: randomUUID(), noticeShownAt: null };
    await persistState(freshState);
    return freshState;
  }

  function clearFlushTimer(): void {
    flushTimer.cancel();
  }

  function dropUnsent(): void {
    queue = [];
    clearFlushTimer();
    heldGenerationRowsByKey.clear();
    generationTimer.cancel();
  }

  function scheduleFlush(): void {
    flushTimer.schedule();
  }

  function enqueue(event: TelemetryEventName, properties: Record<string, unknown>): void {
    queue.push({ event, timestamp: now().toISOString(), properties });
    if (queue.length > MAX_QUEUED_EVENTS) queue = queue.slice(queue.length - MAX_QUEUED_EVENTS);
    if (queue.length >= FLUSH_AT_EVENT_COUNT) {
      void flush();
      return;
    }
    scheduleFlush();
  }

  function allowlistedProperties<EventName extends TelemetryEventName>(event: EventName, properties: TelemetryEventProperties<EventName>): Record<string, unknown> | null {
    const parsed = TELEMETRY_EVENT_SCHEMAS[event].safeParse(properties);
    if (parsed.success) return parsed.data;
    log.warnOnce(`invalid:${event}`, 'dropped an event that failed its allowlist', { event });
    return null;
  }

  function capture<EventName extends TelemetryEventName>(event: EventName, properties: TelemetryEventProperties<EventName>): void {
    if (!isEnabled()) return;
    const allowedProperties = allowlistedProperties(event, properties);
    if (allowedProperties) enqueue(event, allowedProperties);
  }

  async function captureConfirmed<EventName extends TelemetryEventName>(event: EventName, properties: TelemetryEventProperties<EventName>, eventId: string): Promise<boolean> {
    await stateStore.load();
    await firstRemoteSwitchCheck;
    const parsed = TELEMETRY_EVENT_SCHEMAS[event].safeParse(properties);
    if (!parsed.success || !isEnabled()) return true;
    return send([{ event, timestamp: now().toISOString(), properties: parsed.data, uuid: eventId }], SEND_TIMEOUT_MS);
  }

  async function readSetupSnapshotOrNone(maxWaitMs: number): Promise<Partial<SetupSnapshot>> {
    if (!options.readSetupSnapshot) return {};
    let timer: NodeJS.Timeout | undefined;
    const waitedTooLong = new Promise<Partial<SetupSnapshot>>((resolve) => {
      if (!Number.isFinite(maxWaitMs)) return;
      timer = setTimeout(() => resolve({}), maxWaitMs);
      timer.unref();
    });
    try {
      return await Promise.race([options.readSetupSnapshot(), waitedTooLong]);
    } catch (error) {
      log.warnOnce('setup-snapshot-failed', 'could not read the setup snapshot', { error: errorKind(error) });
      return {};
    } finally {
      clearTimeout(timer);
    }
  }

  async function withInstallProperties(batch: QueuedEvent[], setupSnapshotMaxWaitMs: number): Promise<QueuedEvent[]> {
    if (!batch.some((queued) => PERSON_PROPERTY_EVENTS.has(queued.event))) return batch;
    const setupSnapshot = await readSetupSnapshotOrNone(setupSnapshotMaxWaitMs);
    const personProperties = buildPersonProperties(firstSeen);
    return batch.map((queued) => (PERSON_PROPERTY_EVENTS.has(queued.event) ? { ...queued, properties: { ...setupSnapshot, ...queued.properties, ...personProperties } } : queued));
  }

  function captureExceptionOnce(properties: ExceptionProperties): void {
    if (!isEnabled()) return;
    const fingerprint = exceptionFingerprint(properties);
    if (reportedExceptionFingerprints.has(fingerprint)) return;
    if (reportedExceptionFingerprints.size >= MAX_REPORTED_EXCEPTION_FINGERPRINTS) return;
    reportedExceptionFingerprints.add(fingerprint);
    capture('$exception', properties);
  }

  function captureException(error: unknown, { handled }: { handled: boolean }): void {
    captureExceptionOnce(buildExceptionProperties(error, { handled, packageRoot: options.packageRoot }));
  }

  function captureClientError(report: ClientErrorReport): void {
    captureExceptionOnce(buildBrowserExceptionProperties(report));
  }

  function recordFatalCrash(error: unknown): void {
    if (!pendingCrashFilePath || !isEnabled()) return;
    const properties = buildExceptionProperties(error, { handled: false, packageRoot: options.packageRoot });
    const report = PendingCrashReport.safeParse({ timestamp: now().toISOString(), properties });
    if (!report.success) return;
    try {
      writeJsonAtomicSync(pendingCrashFilePath, report.data, { mkdir: true });
    } catch (writeError) {
      log.warnOnce('crash-write-failed', 'could not record the crash', { error: errorKind(writeError) });
    }
  }

  function watchForCrashes(source: CrashEventSource = process): void {
    if (crashEventSource) return;
    crashEventSource = source;
    source.on(CRASH_MONITOR_EVENT, recordFatalCrash);
  }

  function stopWatchingForCrashes(): void {
    crashEventSource?.off(CRASH_MONITOR_EVENT, recordFatalCrash);
    crashEventSource = null;
  }

  function errorKind(error: unknown): string {
    return error instanceof Error ? error.name : 'NonError';
  }

  async function readPendingCrash(filePath: string): Promise<PendingCrashReport | null> {
    const outcome = await loadJsonStateFile({
      filePath,
      parse: (raw: unknown) => {
        const report = PendingCrashReport.safeParse(raw);
        return report.success ? report.data : null;
      },
      quarantine: false,
      includeNotDir: false,
    });
    if (outcome.status === 'loaded') return outcome.value;
    if (outcome.status === 'corrupt') log.warnOnce('crash-invalid', 'dropped an unreadable pending crash report');
    if (outcome.status === 'unreadable') log.warnOnce('crash-read-failed', 'could not read the pending crash report', { error: errorKind(outcome.error) });
    return null;
  }

  async function sendPendingCrash(): Promise<void> {
    if (!pendingCrashFilePath) return;
    await stateStore.load();
    await firstRemoteSwitchCheck;
    if (isLocalConsentGiven() && remoteTelemetryState === 'disabled') return;
    const report = isEnabled() ? await readPendingCrash(pendingCrashFilePath) : null;
    if (report && !await send([{ event: '$exception', timestamp: report.timestamp, properties: report.properties }], SEND_TIMEOUT_MS)) return;
    try {
      await fs.promises.rm(pendingCrashFilePath, { force: true });
    } catch (removeError) {
      log.warnOnce('crash-remove-failed', 'could not remove the pending crash report', { error: errorKind(removeError) });
    }
  }

  async function captureAiGenerations(rows: readonly UsageGenerationRollupRow[]): Promise<void> {
    if (rows.length === 0 || !isEnabled()) return;
    mergeGenerationRollups(heldGenerationRowsByKey, new Map(rows.map((row) => [JSON.stringify([row.sessionId, row.model]), row])));
    generationTimer.schedule();
    await ensureInstallState();
  }

  function takeHeldGenerations(installId: string): QueuedEvent[] {
    const rows = [...heldGenerationRowsByKey.values()];
    heldGenerationRowsByKey.clear();
    generationTimer.cancel();
    return buildAiGenerationEvents(rows, installId).flatMap((properties) => {
      const allowedProperties = allowlistedProperties('$ai_generation', properties);
      return allowedProperties ? [{ event: '$ai_generation' as const, timestamp: now().toISOString(), properties: allowedProperties }] : [];
    });
  }

  async function sendHeldGenerations(): Promise<void> {
    try {
      const { installId } = await ensureInstallState();
      if (isStopped) return;
      if (!isCaptureAllowed()) {
        dropUnsent();
        return;
      }
      queue.push(...takeHeldGenerations(installId));
      await flush();
    } catch (error) {
      log.warnOnce('held-generations-failed', 'could not send held usage', { error: errorKind(error) });
    }
  }

  async function send(batch: QueuedEvent[], timeoutMs: number, setupSnapshotMaxWaitMs = Number.POSITIVE_INFINITY): Promise<boolean> {
    try {
      const outgoing = await withInstallProperties(batch, setupSnapshotMaxWaitMs);
      const { installId } = await ensureInstallState();
      if (!isCaptureAllowed()) return false;
      return await post(outgoing, installId, timeoutMs);
    } catch (error) {
      log.warnOnce('send-failed', 'send failed', { error: error instanceof Error ? error.name : String(error) });
      return false;
    }
  }

  async function post(outgoing: QueuedEvent[], installId: string, timeoutMs: number): Promise<boolean> {
    try {
      const response = await fetchFn(telemetryBatchUrl(options.env), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: resolveProjectToken(options.env),
          batch: outgoing.map((queued) => ({
            event: queued.event,
            ...(queued.uuid ? { uuid: queued.uuid } : {}),
            distinct_id: installId,
            timestamp: queued.timestamp,
            properties: { ...queued.properties, ...baseProperties },
          })),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) log.warnOnce(`status:${response.status}`, 'send rejected', { status: response.status });
      return response.ok;
    } catch (error) {
      log.warnOnce('send-failed', 'send failed', { error: error instanceof Error ? error.name : String(error) });
      return false;
    }
  }

  function flushWithin(timeoutMs: number): Promise<void> {
    if (inFlightFlush) return inFlightFlush;
    clearFlushTimer();
    if (!isCaptureAllowed()) {
      dropUnsent();
      return Promise.resolve();
    }
    if (queue.length === 0) return Promise.resolve();
    const batch = queue;
    queue = [];
    inFlightFlush = send(batch, timeoutMs).then(() => undefined).finally(() => {
      inFlightFlush = null;
      if (queue.length > 0 && !isStopped) scheduleFlush();
    });
    return inFlightFlush;
  }

  function flush(): Promise<void> {
    return flushWithin(SEND_TIMEOUT_MS);
  }

  async function fetchFeatureFlags(): Promise<unknown> {
    try {
      const { installId } = await ensureInstallState();
      if (isStopped || !isLocalConsentGiven()) return null;
      const response = await fetchFn(telemetryFlagsUrl(options.env), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: resolveProjectToken(options.env), distinct_id: installId }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!response.ok) {
        log.warnOnce(`flags-status:${response.status}`, 'flag check rejected', { status: response.status });
        return null;
      }
      return await response.json();
    } catch (error) {
      log.warnOnce('flags-failed', 'flag check failed', { error: errorKind(error) });
      return null;
    }
  }

  async function checkRemoteSwitch(): Promise<void> {
    if (isStopped || !isLocalConsentGiven()) return;
    const featureFlags = await fetchFeatureFlags();
    const nextRemoteTelemetryState = decideRemoteTelemetryState(remoteTelemetryState, featureFlags);
    const hasRemoteStateChanged = nextRemoteTelemetryState !== remoteTelemetryState;
    remoteTelemetryState = nextRemoteTelemetryState;
    if (nextRemoteTelemetryState === 'disabled') dropUnsent();
    if (!hasRemoteStateChanged || !state) return;
    await persistState({ ...state, remoteDisabled: nextRemoteTelemetryState === 'disabled' });
  }

  function startRemoteSwitchChecks(): void {
    if (remoteSwitchTimer || isStopped) return;
    remoteSwitchTimer = setInterval(() => void checkRemoteSwitch(), REMOTE_SWITCH_CHECK_INTERVAL_MS);
    remoteSwitchTimer.unref();
    firstRemoteSwitchCheck = checkRemoteSwitch();
  }

  async function sendRemaining(): Promise<void> {
    clearFlushTimer();
    const remaining = queue;
    queue = [];
    if (heldGenerationRowsByKey.size > 0) {
      const { installId } = await ensureInstallState();
      remaining.push(...takeHeldGenerations(installId));
    }
    if (remaining.length > 0) await send(remaining, STOP_SEND_TIMEOUT_MS, STOP_SETUP_SNAPSHOT_WAIT_MS);
  }

  async function stop(): Promise<void> {
    if (isStopped) return;
    const isConsentGiven = isEnabled();
    isStopped = true;
    stopWatchingForCrashes();
    clearInterval(heartbeatTimer);
    if (remoteSwitchTimer) clearInterval(remoteSwitchTimer);
    if (!isConsentGiven) dropUnsent();
    await Promise.all([inFlightFlush, sendRemaining()]);
    await stateStore.idle();
  }

  async function consumeFirstRunNotice(): Promise<boolean> {
    if (!isEnabled()) return false;
    const installState = await ensureInstallState();
    if (installState.noticeShownAt) return false;
    await persistState({ ...installState, noticeShownAt: now().toISOString() });
    return true;
  }

  function currentInstallId(): string | null {
    if (!isEnabled()) return null;
    return state?.installId ?? null;
  }

  async function writeStateDurably(nextState: TelemetryState): Promise<boolean> {
    state = nextState;
    try {
      if (options.stateFilePath) await writeJsonAtomic(options.stateFilePath, nextState, { mkdir: true });
    } catch (error) {
      log.warnOnce('deletion-state-write-failed', 'could not record the new install id', { error: errorKind(error) });
      return false;
    }
    await persistState(nextState);
    return true;
  }

  function linkOwner(workosUserId: string): void {
    capture('$set', { $set: { cloud_account: workosUserId } });
  }

  async function requestDataDeletion(): Promise<boolean> {
    await stateStore.load();
    while (inFlightFlush) await inFlightFlush;
    const deletedState = state;
    if (!deletedState) return true;
    if (remoteTelemetryState === 'disabled') return false;
    dropUnsent();
    if (!await writeStateDurably({ ...deletedState, installId: randomUUID() })) {
      state = deletedState;
      return false;
    }
    const deletionRequest: QueuedEvent = { event: 'data_deletion_requested', timestamp: now().toISOString(), properties: {} };
    if (await post([deletionRequest], deletedState.installId, SEND_TIMEOUT_MS)) {
      options.onInstallIdChange?.();
      return true;
    }
    await writeStateDurably(deletedState);
    return false;
  }

  function applyConfig(): void {
    const isLocalConsentNowGiven = isLocalConsentGiven();
    const isLocalConsentTurnedOn = isLocalConsentNowGiven && !wasLocalConsentGiven;
    wasLocalConsentGiven = isLocalConsentNowGiven;
    if (isLocalConsentTurnedOn) void checkRemoteSwitch().then(ensureInstallState).then(() => options.onInstallIdChange?.());
    if (isCaptureAllowed()) return;
    dropUnsent();
  }

  return {
    capture,
    captureConfirmed, captureException, captureClientError, captureAiGenerations, recordFatalCrash, watchForCrashes, sendPendingCrash,
    checkRemoteSwitch, startRemoteSwitchChecks, flush, stop, consumeFirstRunNotice, applyConfig, isEnabled, currentInstallId, requestDataDeletion, linkOwner,
  };
}

export { createTelemetry };
export type { Telemetry, TelemetryOptions };
