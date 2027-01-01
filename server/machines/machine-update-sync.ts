import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { z } from 'zod';

import { compareReleaseVersions } from '../../shared/build-channel.ts';
import {
  LINKED_HOME_HEADER, MACHINE_FRAME_MAX_BYTES, MACHINE_UPDATE_BINARY_COMMIT_SUFFIX, MACHINE_UPDATE_BINARY_PLAN_ROUTE,
  MACHINE_UPDATE_BINARY_UPLOAD_ROUTE, MACHINE_UPDATE_RELEASE_ROUTE, MachineUpdateBinaryCommitReply,
  MachineUpdateBinaryPlanReply, MachineUpdateBinaryUploadReply, MachineUpdateReleaseReply,
} from '../../shared/contracts/machines.ts';
import type { MachineUpdateBinaryFileSpec, MachineUpdateDirection, MachineUpdateNotice, MachineUpdateState, MachineView } from '../../shared/contracts/machines.ts';
import type { UpdateJournal } from '../../shared/contracts/update-journal.ts';
import { clock } from '../../shared/clock.ts';
import { errorMessage, isMissingFileError } from '../../shared/text.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import type { UpdateStatus } from '../backend/backend-update.ts';
import { parseJsonOrNull } from '../core/json-core.ts';
import { shippedProgramFileNames } from '../core/runtime-paths.ts';
import { cappedResponseText } from '../http-body.ts';
import {
  decideMachineSyncAction, extractSemverFromBuild, isBinariesPendingReason, isTransientCheckFailureReason,
  nextMachineUpdateState, nextSyncBackoffMs, NO_RELEASE_RETRY_MS, RESTART_RECOVERY_TIMEOUT_MS, syncKeyOf, updateDirectionOf,
} from './core/machine-update-core.ts';
import type { MachineSyncAction, MachineUpdateEvent } from './core/machine-update-core.ts';
import { cookieHeaderOf } from './machine-client.ts';
import { sanitizeUpdateDetail, sha256OfFile } from './update-routes.ts';
import type { MachineUpdatePort } from './update-routes.ts';

const RELEASE_TRIGGER_TIMEOUT_MS = 3 * 60_000;
const BINARY_PLAN_TIMEOUT_MS = 60_000;
const BINARY_UPLOAD_TIMEOUT_MS = 10 * 60_000;
const BINARY_COMMIT_TIMEOUT_MS = 2 * 60_000;
const BUSY_RETRY_MS = 30_000;
const UPLOAD_REPLY_CAP_BYTES = 64 * 1024;
const ABORTED_NO_ACTION: SyncStepOutcome = { kind: 'no-action', retryAfterMs: Number.POSITIVE_INFINITY };

interface LocalShippedBinary extends MachineUpdateBinaryFileSpec { filePath: string; }
interface MachineSyncRecord {
  direction: MachineUpdateDirection; state: MachineUpdateState; detail: string | null;
  lastSyncKey: string | null; failureCount: number;
  activeRunId: number | null; timer: TimerHandle | null; abortController: AbortController;
}
interface ActiveSelfUpdateRun { promise: Promise<SyncStepOutcome>; requestedVersion: string | undefined; }
type SyncStepOutcome =
  | { kind: 'restarting'; detail: string | null }
  | { kind: 'waiting-for-idle'; detail: string | null; retryAfterMs?: number }
  | { kind: 'no-action'; retryAfterMs: number }
  | { kind: 'failed'; detail: string; retryAfterMs?: number };
type StreamPutOutcome = { ok: true; status: number; bodyText: string } | { ok: false; detail: string };
type PeerPostOutcome<Reply> = { kind: 'answered'; status: number; reply: Reply } | { kind: 'not-found' } | { kind: 'unanswered' };

interface MachineUpdateSyncOptions {
  registry: { events: { on(event: 'change', listener: (view: MachineView) => void): unknown; on(event: 'removed', listener: (machineId: string) => void): unknown }; list(): MachineView[]; homeId(): string };
  isLinkBack?: (machineId: string) => boolean;
  readDeviceCookie: (machineId: string) => Promise<string | null>;
  ownBuild: string; ownVersion?: string; update: () => MachineUpdatePort; onNoticeChanged: (machineId: string) => void;
  platform?: NodeJS.Platform; arch?: string; now?: () => number; setTimeoutFn?: SetTimeoutFn; clearTimeoutFn?: ClearTimeoutFn; log?: Pick<Console, 'log' | 'warn'>;
}
interface SyncCoordinatorState {
  options: MachineUpdateSyncOptions; ownVersion: string | null; platform: NodeJS.Platform; arch: string;
  now: () => number; setTimeoutFn: SetTimeoutFn; clearTimeoutFn: ClearTimeoutFn; log: Pick<Console, 'log' | 'warn'>;
  recordByMachineId: Map<string, MachineSyncRecord>; cooldownUntilByKey: Map<string, number>;
  selfUpdateNextAllowedAtMs: number; selfUpdateRun: ActiveSelfUpdateRun | null;
  nextRunId: number; lifecycle: 'running' | 'stopped'; recheckMachine: (machineId: string) => void;
}

function isStagedAtLeast(journal: UpdateJournal, requestedVersion: string | undefined): boolean {
  return journal.state === 'staged' && journal.toVersion !== null && requestedVersion !== undefined && compareReleaseVersions(journal.toVersion, requestedVersion) >= 0;
}

function doesRunCoverVersion(activeVersion: string | undefined, requestedVersion: string | undefined): boolean {
  if (activeVersion === undefined) return requestedVersion === undefined;
  return requestedVersion !== undefined && compareReleaseVersions(activeVersion, requestedVersion) >= 0;
}

function applyFailureRetryMs(reason: string | null): number | undefined {
  if (isBinariesPendingReason(reason)) return NO_RELEASE_RETRY_MS;
  if (reason === 'already-running') return BUSY_RETRY_MS;
  return undefined;
}

async function postMachineUpdate<Reply>(options: {
  machineUrl: string; deviceCookie: string; homeId: string; route: string; body: object; timeoutMs: number; signal: AbortSignal; replySchema: z.ZodType<Reply>;
}): Promise<PeerPostOutcome<Reply>> {
  if (options.signal.aborted) return { kind: 'unanswered' };
  try {
    const response = await fetch(new URL(options.route, options.machineUrl), {
      method: 'POST', redirect: 'manual', body: JSON.stringify(options.body),
      headers: { accept: 'application/json', cookie: cookieHeaderOf(options.deviceCookie), 'content-type': 'application/json', [LINKED_HOME_HEADER]: options.homeId },
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]),
    });
    const parsed = options.replySchema.safeParse(parseJsonOrNull(await cappedResponseText(response, MACHINE_FRAME_MAX_BYTES)));
    if (parsed.success) return { kind: 'answered', status: response.status, reply: parsed.data };
    return response.status === 404 ? { kind: 'not-found' } : { kind: 'unanswered' };
  } catch { return { kind: 'unanswered' }; }
}

async function collectLocalShippedBinaries(executablePath: string, platform: NodeJS.Platform): Promise<LocalShippedBinary[]> {
  const binDir = path.dirname(executablePath);
  const collected: LocalShippedBinary[] = [];
  for (const fileName of shippedProgramFileNames(platform)) {
    const filePath = path.join(binDir, fileName);
    let stats: fs.Stats;
    try { stats = await fs.promises.stat(filePath); } catch (error) {
      if (isMissingFileError(error, { includeNotDir: false })) continue;
      throw error;
    }
    if (!stats.isFile() || stats.size <= 0) continue;
    collected.push({ fileName, filePath, sizeBytes: stats.size, sha256: await sha256OfFile(filePath) });
  }
  return collected;
}

function streamFilePut(options: {
  machineUrl: string; route: string; deviceCookie: string; homeId: string; filePath: string; sizeBytes: number; timeoutMs: number; signal: AbortSignal;
}): Promise<StreamPutOutcome> {
  if (options.signal.aborted) return Promise.resolve({ ok: false, detail: 'Binary upload aborted.' });
  return new Promise((resolve) => {
    const targetUrl = new URL(options.route, options.machineUrl);
    const transport = targetUrl.protocol === 'https:' ? https : http;
    let putStatus: 'open' | 'settled' = 'open';
    const settlePut = (putOutcome: StreamPutOutcome) => {
      if (putStatus === 'settled') return;
      putStatus = 'settled';
      options.signal.removeEventListener('abort', onAbort);
      resolve(putOutcome);
    };
    const fileStream = fs.createReadStream(options.filePath);
    const request = transport.request(targetUrl, {
      method: 'PUT', timeout: options.timeoutMs,
      headers: { accept: 'application/json', cookie: cookieHeaderOf(options.deviceCookie), [LINKED_HOME_HEADER]: options.homeId, 'content-type': 'application/octet-stream', 'content-length': String(options.sizeBytes) },
    }, (response) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      response.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > UPLOAD_REPLY_CAP_BYTES) { response.destroy(); request.destroy(); settlePut({ ok: false, detail: 'Binary upload reply exceeded size cap.' }); return; }
        chunks.push(chunk);
      });
      response.on('end', () => settlePut({ ok: true, status: response.statusCode ?? 0, bodyText: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', (error) => settlePut({ ok: false, detail: errorMessage(error) }));
    });
    const onAbort = () => { fileStream.destroy(); request.destroy(new Error('binary upload aborted')); settlePut({ ok: false, detail: 'Binary upload aborted.' }); };
    options.signal.addEventListener('abort', onAbort, { once: true });
    request.on('timeout', () => request.destroy(new Error('binary upload timed out')));
    request.on('error', (error) => { fileStream.destroy(); settlePut({ ok: false, detail: errorMessage(error) }); });
    fileStream.on('error', (error) => { request.destroy(error); settlePut({ ok: false, detail: errorMessage(error) }); });
    request.on('close', () => fileStream.destroy());
    fileStream.pipe(request);
  });
}

function outcomeFromPeerReply(outcome: string, detail: string | null): SyncStepOutcome {
  if (outcome === 'restarting') return { kind: 'restarting', detail: detail ?? 'Restarting peer onto the updated build.' };
  if (outcome === 'waiting-for-idle') return { kind: 'waiting-for-idle', detail: detail ?? 'Update staged on peer; waiting for unkept sessions to finish.' };
  if (outcome === 'unsupported') return { kind: 'no-action', retryAfterMs: Number.POSITIVE_INFINITY };
  if (outcome === 'busy') return { kind: 'failed', detail: detail ?? 'Peer is busy applying another update.', retryAfterMs: BUSY_RETRY_MS };
  if (outcome === 'ineligible' || outcome === 'no-release') return { kind: 'failed', detail: detail ?? 'Peer cannot apply this update automatically.', retryAfterMs: NO_RELEASE_RETRY_MS };
  return { kind: 'failed', detail: detail ?? 'Peer update failed.' };
}

function selfRestartOutcome(updatePort: MachineUpdatePort): SyncStepOutcome {
  const journal = updatePort.getUpdateJournal();
  if (journal.state === 'failed') return { kind: 'failed', detail: journal.reason ?? 'Release update failed.', retryAfterMs: applyFailureRetryMs(journal.reason) };
  if (journal.state === 'running') return { kind: 'failed', detail: 'An update download is already in progress.', retryAfterMs: BUSY_RETRY_MS };
  const restartOutcome = updatePort.requestKeeperSafeRestart();
  if (restartOutcome === 'restarting') return { kind: 'restarting', detail: 'Restarting this machine onto the new build.' };
  if (restartOutcome === 'waiting-for-idle') return { kind: 'waiting-for-idle', detail: 'Update ready; waiting for active sessions to finish before restarting.' };
  return { kind: 'failed', detail: 'Staged update was not ready to restart.' };
}

async function applyOrJoinSelfDownload(updatePort: MachineUpdatePort, status: UpdateStatus): Promise<SyncStepOutcome> {
  if (status.applyRefusal?.reason === 'already-running') {
    await updatePort.whenIdle();
    return selfRestartOutcome(updatePort);
  }
  if (status.applyRefusal !== null && status.applyRefusal.reason !== 'already-staged') {
    return { kind: 'failed', detail: status.applyRefusal.message, retryAfterMs: NO_RELEASE_RETRY_MS };
  }
  if (status.applyRefusal?.reason !== 'already-staged') {
    const applied = await updatePort.applyUpdate();
    if (!applied.ok && applied.reason === 'already-running') {
      await updatePort.whenIdle();
      return selfRestartOutcome(updatePort);
    }
    if (!applied.ok && applied.reason !== 'already-staged') {
      return { kind: 'failed', detail: applied.message, retryAfterMs: applyFailureRetryMs(applied.reason) };
    }
  }
  return selfRestartOutcome(updatePort);
}

async function runSelfUpdate(updatePort: MachineUpdatePort, requestedVersion: string | undefined): Promise<SyncStepOutcome> {
  if (!updatePort.isAutoSelfUpdateAllowed()) return ABORTED_NO_ACTION;
  if (isStagedAtLeast(updatePort.getUpdateJournal(), requestedVersion)) return selfRestartOutcome(updatePort);
  const status = await updatePort.checkNow();
  if (status.flavor !== 'binary') return ABORTED_NO_ACTION;
  if (!status.updateAvailable && isTransientCheckFailureReason(status.reason)) {
    return { kind: 'failed', detail: 'Could not check GitHub Releases; retrying shortly.' };
  }
  if (!status.updateAvailable) return { kind: 'no-action', retryAfterMs: NO_RELEASE_RETRY_MS };
  const outcome = await applyOrJoinSelfDownload(updatePort, status);
  if (outcome.kind === 'waiting-for-idle' && !isStagedAtLeast(updatePort.getUpdateJournal(), requestedVersion)) {
    return { ...outcome, retryAfterMs: NO_RELEASE_RETRY_MS };
  }
  return outcome;
}

async function uploadNeededBinaries(options: {
  machineUrl: string; deviceCookie: string; homeId: string; sessionId: string;
  neededFiles: readonly string[]; binaryByName: ReadonlyMap<string, LocalShippedBinary>; signal: AbortSignal;
}): Promise<string | null> {
  for (const fileName of options.neededFiles) {
    if (options.signal.aborted) return 'Binary upload aborted.';
    const localBinary = options.binaryByName.get(fileName);
    if (localBinary === undefined) return `Peer requested unexpected binary file: ${fileName}`;
    const route = `${MACHINE_UPDATE_BINARY_UPLOAD_ROUTE}/${encodeURIComponent(options.sessionId)}/${encodeURIComponent(fileName)}`;
    const uploaded = await streamFilePut({
      machineUrl: options.machineUrl, route, deviceCookie: options.deviceCookie, homeId: options.homeId,
      filePath: localBinary.filePath, sizeBytes: localBinary.sizeBytes, timeoutMs: BINARY_UPLOAD_TIMEOUT_MS, signal: options.signal,
    });
    if (!uploaded.ok) return uploaded.detail;
    const parsed = MachineUpdateBinaryUploadReply.safeParse(parseJsonOrNull(uploaded.bodyText));
    if (!parsed.success) return `Binary upload returned HTTP ${uploaded.status}.`;
    if (!parsed.data.ok) return parsed.data.detail ?? 'Binary upload rejected by peer.';
  }
  return null;
}

async function runPeerBinaryPush(options: {
  machineUrl: string; deviceCookie: string; homeId: string; targetVersion: string | null;
  executablePath: string; platform: NodeJS.Platform; arch: string; signal: AbortSignal;
}): Promise<SyncStepOutcome> {
  if (options.targetVersion === null) return { kind: 'failed', detail: 'Current build has no valid release version for binary push.', retryAfterMs: NO_RELEASE_RETRY_MS };
  const localBinaries = await collectLocalShippedBinaries(options.executablePath, options.platform);
  if (localBinaries.length === 0) return { kind: 'failed', detail: 'No standalone Glimmervoid binaries found to push.', retryAfterMs: NO_RELEASE_RETRY_MS };
  const planAnswer = await postMachineUpdate({
    machineUrl: options.machineUrl, deviceCookie: options.deviceCookie, homeId: options.homeId,
    route: MACHINE_UPDATE_BINARY_PLAN_ROUTE, timeoutMs: BINARY_PLAN_TIMEOUT_MS, signal: options.signal, replySchema: MachineUpdateBinaryPlanReply,
    body: { platform: options.platform, arch: options.arch, targetVersion: options.targetVersion, files: localBinaries.map(({ fileName, sizeBytes, sha256 }) => ({ fileName, sizeBytes, sha256 })) },
  });
  if (options.signal.aborted || planAnswer.kind === 'not-found') return ABORTED_NO_ACTION;
  if (planAnswer.kind === 'unanswered') return { kind: 'failed', detail: 'Peer did not answer the binary update plan request.' };
  if (!planAnswer.reply.ok) return outcomeFromPeerReply(planAnswer.reply.outcome, planAnswer.reply.detail ?? null);
  const uploadFailure = await uploadNeededBinaries({
    machineUrl: options.machineUrl, deviceCookie: options.deviceCookie, homeId: options.homeId,
    sessionId: planAnswer.reply.sessionId, neededFiles: planAnswer.reply.neededFiles,
    binaryByName: new Map(localBinaries.map((binary) => [binary.fileName, binary])), signal: options.signal,
  });
  if (options.signal.aborted) return ABORTED_NO_ACTION;
  if (uploadFailure !== null) return { kind: 'failed', detail: uploadFailure };
  const commitAnswer = await postMachineUpdate({
    machineUrl: options.machineUrl, deviceCookie: options.deviceCookie, homeId: options.homeId,
    route: `${MACHINE_UPDATE_BINARY_UPLOAD_ROUTE}/${encodeURIComponent(planAnswer.reply.sessionId)}${MACHINE_UPDATE_BINARY_COMMIT_SUFFIX}`,
    body: { targetVersion: options.targetVersion }, timeoutMs: BINARY_COMMIT_TIMEOUT_MS, signal: options.signal, replySchema: MachineUpdateBinaryCommitReply,
  });
  if (options.signal.aborted || commitAnswer.kind === 'not-found') return ABORTED_NO_ACTION;
  if (commitAnswer.kind === 'unanswered') return { kind: 'failed', detail: 'Peer did not answer the binary update commit request.' };
  return outcomeFromPeerReply(commitAnswer.reply.outcome, commitAnswer.reply.detail ?? null);
}

async function runPeerReleaseUpdate(options: {
  machineUrl: string; deviceCookie: string; homeId: string; targetVersion: string | null;
  canFallbackToBinaryPush: boolean; executablePath: string | null; platform: NodeJS.Platform; arch: string; signal: AbortSignal;
}): Promise<SyncStepOutcome> {
  const answer = await postMachineUpdate({
    machineUrl: options.machineUrl, deviceCookie: options.deviceCookie, homeId: options.homeId,
    route: MACHINE_UPDATE_RELEASE_ROUTE, body: options.targetVersion === null ? {} : { requestedVersion: options.targetVersion },
    timeoutMs: RELEASE_TRIGGER_TIMEOUT_MS, signal: options.signal, replySchema: MachineUpdateReleaseReply,
  });
  if (options.signal.aborted || answer.kind === 'not-found') return ABORTED_NO_ACTION;
  if (answer.kind === 'unanswered') return { kind: 'failed', detail: 'Peer did not answer the release update request.' };
  if (answer.reply.outcome === 'no-release' && options.canFallbackToBinaryPush && options.executablePath !== null) {
    return runPeerBinaryPush({
      machineUrl: options.machineUrl, deviceCookie: options.deviceCookie, homeId: options.homeId,
      targetVersion: options.targetVersion, executablePath: options.executablePath, platform: options.platform, arch: options.arch, signal: options.signal,
    });
  }
  return outcomeFromPeerReply(answer.reply.outcome, answer.reply.detail ?? null);
}

function clearRecordTimer(state: SyncCoordinatorState, record: MachineSyncRecord): void {
  if (record.timer === null) return;
  state.clearTimeoutFn(record.timer);
  record.timer = null;
}

function transitionRecord(state: SyncCoordinatorState, machineId: string, record: MachineSyncRecord, event: MachineUpdateEvent, detail: string | null): void {
  const nextState = nextMachineUpdateState(record.state, event);
  const sanitized = sanitizeUpdateDetail(detail);
  if (nextState === record.state && sanitized === record.detail) return;
  record.state = nextState;
  record.detail = sanitized;
  state.options.onNoticeChanged(machineId);
}

function scheduleMachineRecheck(state: SyncCoordinatorState, machineId: string, record: MachineSyncRecord, delayMs: number): void {
  clearRecordTimer(state, record);
  if (state.lifecycle === 'stopped' || !Number.isFinite(delayMs)) return;
  record.timer = unrefTimer(state.setTimeoutFn(() => {
    record.timer = null;
    state.recheckMachine(machineId);
  }, Math.max(0, delayMs)));
}

function armRestartRecoveryTimeout(state: SyncCoordinatorState, machineId: string, record: MachineSyncRecord, syncKey: string): void {
  clearRecordTimer(state, record);
  if (state.lifecycle === 'stopped') return;
  record.timer = unrefTimer(state.setTimeoutFn(() => {
    record.timer = null;
    if (record.state !== 'restarting' || state.recordByMachineId.get(machineId) !== record) return;
    record.failureCount += 1;
    const retryMs = nextSyncBackoffMs(record.failureCount);
    recordCooldown(state, machineId, record, syncKey, state.now() + retryMs);
    transitionRecord(state, machineId, record, 'sync-failed', 'Timed out waiting for peer to finish restarting.');
    scheduleMachineRecheck(state, machineId, record, retryMs);
  }, RESTART_RECOVERY_TIMEOUT_MS));
}

function recordCooldown(state: SyncCoordinatorState, machineId: string, record: MachineSyncRecord, syncKey: string, nextAllowedAtMs: number): void {
  state.cooldownUntilByKey.set(`${machineId}|${syncKey}`, nextAllowedAtMs);
  if (record.direction === 'update-this-machine' && Number.isFinite(nextAllowedAtMs)) {
    state.selfUpdateNextAllowedAtMs = Math.max(state.selfUpdateNextAllowedAtMs, nextAllowedAtMs);
  }
}

function applySyncOutcome(state: SyncCoordinatorState, machineId: string, record: MachineSyncRecord, syncKey: string, stepOutcome: SyncStepOutcome): void {
  record.lastSyncKey = syncKey;
  if (stepOutcome.kind === 'restarting') {
    record.failureCount = 0;
    transitionRecord(state, machineId, record, 'peer-restarting', stepOutcome.detail);
    armRestartRecoveryTimeout(state, machineId, record, syncKey);
    return;
  }
  if (stepOutcome.kind === 'waiting-for-idle') {
    record.failureCount = 0;
    if (stepOutcome.retryAfterMs !== undefined && Number.isFinite(stepOutcome.retryAfterMs)) {
      recordCooldown(state, machineId, record, syncKey, state.now() + stepOutcome.retryAfterMs);
      scheduleMachineRecheck(state, machineId, record, stepOutcome.retryAfterMs);
    }
    transitionRecord(state, machineId, record, 'deferred-for-unkept', stepOutcome.detail);
    return;
  }
  if (stepOutcome.kind === 'no-action') {
    record.failureCount = 0;
    if (Number.isFinite(stepOutcome.retryAfterMs) || record.direction === 'update-that-machine') recordCooldown(state, machineId, record, syncKey, state.now() + stepOutcome.retryAfterMs);
    transitionRecord(state, machineId, record, 'no-action-needed', null);
    scheduleMachineRecheck(state, machineId, record, stepOutcome.retryAfterMs);
    return;
  }
  record.failureCount += 1;
  const retryMs = stepOutcome.retryAfterMs ?? nextSyncBackoffMs(record.failureCount);
  recordCooldown(state, machineId, record, syncKey, state.now() + retryMs);
  transitionRecord(state, machineId, record, 'sync-failed', stepOutcome.detail);
  scheduleMachineRecheck(state, machineId, record, retryMs);
}

async function runCoalescedSelfUpdate(state: SyncCoordinatorState, updatePort: MachineUpdatePort, requestedVersion: string | undefined): Promise<SyncStepOutcome> {
  while (state.selfUpdateRun !== null) {
    const existing = state.selfUpdateRun;
    const existingOutcome = await existing.promise;
    if (doesRunCoverVersion(existing.requestedVersion, requestedVersion) || isStagedAtLeast(updatePort.getUpdateJournal(), requestedVersion)) return existingOutcome;
  }
  const activeRun: ActiveSelfUpdateRun = {
    requestedVersion,
    promise: runSelfUpdate(updatePort, requestedVersion).finally(() => { if (state.selfUpdateRun === activeRun) state.selfUpdateRun = null; }),
  };
  state.selfUpdateRun = activeRun;
  return activeRun.promise;
}

async function executeSyncAction(state: SyncCoordinatorState, view: MachineView, action: Exclude<MachineSyncAction, { kind: 'none' }>, signal: AbortSignal): Promise<SyncStepOutcome> {
  const updatePort = state.options.update();
  if (action.kind === 'self-update-release') return runCoalescedSelfUpdate(state, updatePort, extractSemverFromBuild(view.info?.build) ?? undefined);
  const machineUrl: string | null = view.entry.url ?? null;
  if (machineUrl === null) return { kind: 'no-action', retryAfterMs: NO_RELEASE_RETRY_MS };
  const deviceCookie = await state.options.readDeviceCookie(view.entry.id);
  if (signal.aborted) return ABORTED_NO_ACTION;
  if (deviceCookie === null) return { kind: 'failed', detail: 'Missing pairing credential for this linked machine.', retryAfterMs: NO_RELEASE_RETRY_MS };
  if (action.kind === 'peer-update-release') {
    return runPeerReleaseUpdate({
      machineUrl, deviceCookie, homeId: state.options.registry.homeId(), targetVersion: state.ownVersion,
      canFallbackToBinaryPush: action.fallbackToBinaryPush, executablePath: updatePort.standaloneExecutablePath(), platform: state.platform, arch: state.arch, signal,
    });
  }
  const executablePath = updatePort.standaloneExecutablePath();
  if (executablePath === null || !updatePort.isStandaloneBinaryInstall()) return { kind: 'failed', detail: 'This machine is not eligible to push standalone binaries.', retryAfterMs: NO_RELEASE_RETRY_MS };
  return runPeerBinaryPush({ machineUrl, deviceCookie, homeId: state.options.registry.homeId(), targetVersion: state.ownVersion, executablePath, platform: state.platform, arch: state.arch, signal });
}

function startMachineSync(state: SyncCoordinatorState, view: MachineView, record: MachineSyncRecord, syncKey: string, action: Exclude<MachineSyncAction, { kind: 'none' }>): void {
  const runId = state.nextRunId + 1;
  state.nextRunId = runId;
  record.activeRunId = runId;
  clearRecordTimer(state, record);
  transitionRecord(state, view.entry.id, record, 'start-sync', action.kind === 'self-update-release' ? 'Checking for a newer Glimmervoid release.' : 'Updating linked machine.');
  executeSyncAction(state, view, action, record.abortController.signal)
    .catch((error: unknown): SyncStepOutcome => {
      state.log.warn(`[machine-update] sync for ${view.entry.id} threw: ${errorMessage(error)}`);
      return { kind: 'failed', detail: errorMessage(error) };
    })
    .then((stepOutcome) => {
      if (record.activeRunId === runId) record.activeRunId = null;
      if (state.lifecycle === 'stopped' || state.recordByMachineId.get(view.entry.id) !== record) return;
      applySyncOutcome(state, view.entry.id, record, syncKey, stepOutcome);
    })
    .catch((error: unknown) => state.log.warn(`[machine-update] failed to apply sync outcome for ${view.entry.id}: ${errorMessage(error)}`));
}

function retireRecord(state: SyncCoordinatorState, record: MachineSyncRecord): void {
  clearRecordTimer(state, record);
  record.abortController.abort();
}

function ensureSyncRecord(state: SyncCoordinatorState, machineId: string, direction: MachineUpdateDirection): MachineSyncRecord {
  const existing = state.recordByMachineId.get(machineId);
  if (existing !== undefined && existing.direction === direction) return existing;
  const created: MachineSyncRecord = { direction, state: 'idle', detail: null, lastSyncKey: null, failureCount: 0, activeRunId: null, timer: null, abortController: new AbortController() };
  state.recordByMachineId.set(machineId, created);
  if (existing !== undefined) { retireRecord(state, existing); state.options.onNoticeChanged(machineId); }
  return created;
}

function shouldSkipSync(state: SyncCoordinatorState, view: MachineView, record: MachineSyncRecord, syncKey: string, updatePort: MachineUpdatePort): boolean {
  if (record.activeRunId !== null) return true;
  if (record.state === 'restarting' && record.lastSyncKey === syncKey) return true;
  if (record.state === 'waiting-for-idle') {
    if (record.direction === 'update-that-machine') return record.lastSyncKey === syncKey;
    if (isStagedAtLeast(updatePort.getUpdateJournal(), extractSemverFromBuild(view.info?.build) ?? undefined)) return true;
  }
  const nowMs = state.now();
  if (record.direction === 'update-this-machine' && nowMs < state.selfUpdateNextAllowedAtMs) return true;
  return nowMs < (state.cooldownUntilByKey.get(`${view.entry.id}|${syncKey}`) ?? 0);
}

function clearSettledRecord(state: SyncCoordinatorState, { entry: { id: machineId }, state: linkState }: MachineView): void {
  const existing = state.recordByMachineId.get(machineId);
  if (existing === undefined || linkState !== 'connected') return;
  retireRecord(state, existing);
  state.recordByMachineId.delete(machineId);
  state.options.onNoticeChanged(machineId);
}

function inspectMachineView(state: SyncCoordinatorState, view: MachineView): void {
  if (state.lifecycle === 'stopped' || state.options.isLinkBack?.(view.entry.id)) return;
  const direction = updateDirectionOf(view);
  if (direction === null) {
    clearSettledRecord(state, view);
    return;
  }
  const syncKey = syncKeyOf({ direction, ownBuild: state.options.ownBuild, remoteBuild: view.info?.build ?? null, remoteProtocol: view.info?.protocol ?? null });
  const record = ensureSyncRecord(state, view.entry.id, direction);
  const updatePort = state.options.update();
  if (shouldSkipSync(state, view, record, syncKey, updatePort)) return;
  const action = decideMachineSyncAction({
    direction, ownVersion: state.ownVersion, ownBuild: state.options.ownBuild, remoteBuild: view.info?.build ?? null, remoteProtocol: view.info?.protocol ?? null,
    canSelfUpdateFromRelease: updatePort.isAutoSelfUpdateAllowed(), canPushOwnBinary: updatePort.isStandaloneBinaryInstall(),
  });
  if (action.kind === 'none') return;
  startMachineSync(state, view, record, syncKey, action);
}

function createMachineUpdateSync(options: MachineUpdateSyncOptions) {
  const state: SyncCoordinatorState = {
    options, ownVersion: options.ownVersion ?? extractSemverFromBuild(options.ownBuild),
    platform: options.platform ?? process.platform, arch: options.arch ?? process.arch,
    now: options.now ?? clock.nowMs, setTimeoutFn: options.setTimeoutFn ?? DEFAULT_TIMER_FNS.setTimeoutFn,
    clearTimeoutFn: options.clearTimeoutFn ?? DEFAULT_TIMER_FNS.clearTimeoutFn, log: options.log ?? console,
    recordByMachineId: new Map(), cooldownUntilByKey: new Map(), selfUpdateNextAllowedAtMs: 0,
    selfUpdateRun: null, nextRunId: 0, lifecycle: 'running',
    recheckMachine: (machineId) => {
      const currentView = options.registry.list().find(({ entry }) => entry.id === machineId);
      if (currentView !== undefined) inspectMachineView(state, currentView);
    },
  };
  options.registry.events.on('change', (view) => inspectMachineView(state, view));
  options.registry.events.on('removed', (machineId) => {
    const existing = state.recordByMachineId.get(machineId);
    for (const key of state.cooldownUntilByKey.keys()) if (key.startsWith(`${machineId}|`)) state.cooldownUntilByKey.delete(key);
    if (existing === undefined) return;
    retireRecord(state, existing);
    state.recordByMachineId.delete(machineId);
  });
  return {
    noticeOf(machineId: string): MachineUpdateNotice | null {
      const record = state.recordByMachineId.get(machineId);
      return record === undefined ? null : { direction: record.direction, state: record.state, detail: record.detail };
    },
    stop(): void {
      state.lifecycle = 'stopped';
      for (const record of state.recordByMachineId.values()) retireRecord(state, record);
      state.recordByMachineId.clear();
    },
  };
}

export { createMachineUpdateSync };
