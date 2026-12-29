import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';

import { compareReleaseVersions } from '../../shared/build-channel.ts';
import {
  MACHINE_UPDATE_BINARY_COMMIT_SUFFIX,
  MACHINE_UPDATE_BINARY_MAX_FILE_BYTES,
  MACHINE_UPDATE_BINARY_PLAN_ROUTE,
  MACHINE_UPDATE_BINARY_UPLOAD_ROUTE,
  MACHINE_UPDATE_RELEASE_ROUTE,
  MachineUpdateBinaryCommitRequest,
  MachineUpdateBinaryPlanRequest,
  MachineUpdateReleaseRequest,
} from '../../shared/contracts/machines.ts';
import type { MachineUpdateBinaryFileSpec, MachineUpdateOutcome } from '../../shared/contracts/machines.ts';
import type { UpdateJournal } from '../../shared/contracts/update-journal.ts';
import { errorMessage, isMissingFileError } from '../../shared/text.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import type { UpdateStatus } from '../backend/backend-update.ts';
import { streamRequestToFile } from '../backend/http/backend-http-uploads.ts';
import { shippedProgramFileNames } from '../core/runtime-paths.ts';
import { isBinarySwitchFlavor } from '../core/update-core.ts';
import type { ImmediateRestartOutcome } from '../idle-restart-wiring.ts';
import type { StagedBinariesInstallInput, UpdateApplyOutcome } from '../update-apply.ts';
import { withoutControlCharacters } from './core/machine-link-core.ts';
import { isBinariesPendingReason, isTransientCheckFailureReason } from './core/machine-update-core.ts';
import { isSameHome, linkedHomeOf, NOT_A_LINKED_HOME } from './linked-home-requests.ts';
import type { AnswerHome, LinkedHome, LinkedHomeCheck } from './linked-home-requests.ts';

const BINARY_SESSION_TTL_MS = 10 * 60_000;
const DISK_HEADROOM_MARGIN_BYTES = 64 * 1024 * 1024;
const INCOMING_DIR_PREFIX = '.glimmervoid-incoming-';
const INCOMING_DIR_RE = /^\.glimmervoid-incoming-[0-9a-f-]+$/;
const BINARY_UPLOAD_PATH_RE = /^\/([^/]+)\/([^/]+)$/;
const DETAIL_MAX_CHARS = 240;

const UPLOAD_ERROR_STATUS = { 'over-cap': 413, aborted: 400, 'write-failed': 500 } as const;

interface MachineUpdatePort {
  checkNow(): Promise<UpdateStatus>;
  applyUpdate(): Promise<UpdateApplyOutcome>;
  installStagedBinaries(input: StagedBinariesInstallInput): Promise<UpdateApplyOutcome>;
  standaloneExecutablePath(): string | null;
  isStandaloneBinaryInstall(): boolean;
  isAutoSelfUpdateAllowed(): boolean;
  whenIdle(): Promise<void>;
  getUpdateStatus(): UpdateStatus | null;
  getUpdateJournal(): UpdateJournal;
  requestKeeperSafeRestart(): ImmediateRestartOutcome;
}

interface MachineUpdateRoutesOptions extends LinkedHomeCheck {
  answerHome: AnswerHome;
  update: () => MachineUpdatePort;
  platform?: NodeJS.Platform;
  arch?: string;
  diskHeadroomMarginBytes?: number;
  sessionTtlMs?: number;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  log?: Pick<Console, 'log' | 'warn'>;
}

interface ActiveBinarySession {
  sessionId: string;
  owner: LinkedHome;
  binDir: string;
  incomingDir: string;
  targetVersion: string;
  expectedByName: Map<string, MachineUpdateBinaryFileSpec>;
  receivedNames: Set<string>;
  ttlTimer: TimerHandle | null;
}

type UpdateRoutePhase =
  | { kind: 'idle' }
  | { kind: 'release-running' }
  | { kind: 'binary-planning' }
  | { kind: 'binary-ready'; session: ActiveBinarySession }
  | { kind: 'binary-uploading'; session: ActiveBinarySession }
  | { kind: 'binary-committing'; session: ActiveBinarySession };

interface UpdateRouteState {
  options: MachineUpdateRoutesOptions;
  platform: NodeJS.Platform;
  arch: string;
  marginBytes: number;
  sessionTtlMs: number;
  setTimeoutFn: SetTimeoutFn;
  clearTimeoutFn: ClearTimeoutFn;
  log: Pick<Console, 'log' | 'warn'>;
  phase: UpdateRoutePhase;
}

function sanitizeDetail(detail: string): string {
  return Array.from(withoutControlCharacters(detail).trim()).slice(0, DETAIL_MAX_CHARS).join('');
}

function sha256OfFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk: Buffer | string) => { hash.update(chunk); });
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function installedSha256OrNull(filePath: string): Promise<string | null> {
  try {
    return await sha256OfFile(filePath);
  } catch (error) {
    if (isMissingFileError(error, { includeNotDir: false })) return null;
    throw error;
  }
}

function outcomeReply(status: number, isOk: boolean, outcome: MachineUpdateOutcome, detail: string | null = null) {
  return { status, body: { ok: isOk, outcome, detail: detail === null ? null : sanitizeDetail(detail) } };
}

function restartOutcomeReply(outcome: ImmediateRestartOutcome) {
  if (outcome === 'restarting') return outcomeReply(200, true, 'restarting');
  if (outcome === 'waiting-for-idle') {
    return outcomeReply(200, true, 'waiting-for-idle', 'Update staged; waiting for active unkept sessions to finish before restarting.');
  }
  return outcomeReply(200, false, 'failed', 'Staged update was not ready to restart.');
}

function isMatchingStagedJournal(journal: UpdateJournal, requestedVersion: string | undefined): boolean {
  if (journal.state !== 'staged') return false;
  if (requestedVersion === undefined) return true;
  return journal.toVersion !== null && compareReleaseVersions(journal.toVersion, requestedVersion) === 0;
}

function validatePlanFiles(files: readonly MachineUpdateBinaryFileSpec[], platform: NodeJS.Platform): string | null {
  const allowed = new Set(shippedProgramFileNames(platform));
  const seen = new Set<string>();
  for (const file of files) {
    if (path.basename(file.fileName) !== file.fileName || !allowed.has(file.fileName)) return `Disallowed binary file name: ${file.fileName}`;
    if (seen.has(file.fileName)) return `Duplicate binary file name: ${file.fileName}`;
    if (file.sizeBytes > MACHINE_UPDATE_BINARY_MAX_FILE_BYTES) return `Binary file exceeds size cap: ${file.fileName}`;
    seen.add(file.fileName);
  }
  return null;
}

async function removeDirectoryQuietly(dirPath: string, log: Pick<Console, 'warn'>): Promise<void> {
  try {
    await fs.promises.rm(dirPath, { recursive: true, force: true });
  } catch (error) {
    log.warn(`[machine-update] failed to remove ${dirPath}: ${errorMessage(error)}`);
  }
}

async function cleanOrphanedIncomingDirs(binDir: string, log: Pick<Console, 'warn'>): Promise<void> {
  let entries: string[] = [];
  try {
    entries = await fs.promises.readdir(binDir);
  } catch (error) {
    log.warn(`[machine-update] could not list ${binDir}: ${errorMessage(error)}`);
    return;
  }
  for (const entry of entries) {
    if (INCOMING_DIR_RE.test(entry)) await removeDirectoryQuietly(path.join(binDir, entry), log);
  }
}

async function hasDiskHeadroom(binDir: string, neededBytes: number, marginBytes: number): Promise<boolean> {
  if (neededBytes === 0) return true;
  const stats = await fs.promises.statfs(binDir);
  return stats.bavail * stats.bsize >= neededBytes * 2 + marginBytes;
}

async function findNeededFiles(binDir: string, files: readonly MachineUpdateBinaryFileSpec[]): Promise<MachineUpdateBinaryFileSpec[]> {
  const needed: MachineUpdateBinaryFileSpec[] = [];
  for (const file of files) {
    const installedHash = await installedSha256OrNull(path.join(binDir, file.fileName));
    if (installedHash !== file.sha256) needed.push(file);
  }
  return needed;
}

function sendJson(response: Response, status: number, body: object): void {
  response.setHeader('Cache-Control', 'no-store');
  response.status(status).json(body);
}

function routeParamText(value: string | string[] | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function decodeRouteSegment(segment: string | undefined): string | null {
  if (!segment) return null;
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function sessionOfPhase(phase: UpdateRoutePhase): ActiveBinarySession | null {
  return 'session' in phase ? phase.session : null;
}

function clearSession(state: UpdateRouteState, session: ActiveBinarySession): Promise<void> {
  if (session.ttlTimer !== null) state.clearTimeoutFn(session.ttlTimer);
  session.ttlTimer = null;
  if (sessionOfPhase(state.phase) === session) state.phase = { kind: 'idle' };
  return removeDirectoryQuietly(session.incomingDir, state.log);
}

function armSessionTtl(state: UpdateRouteState, session: ActiveBinarySession): void {
  if (session.ttlTimer !== null) state.clearTimeoutFn(session.ttlTimer);
  session.ttlTimer = unrefTimer(state.setTimeoutFn(() => {
    if (state.phase.kind !== 'binary-ready' || state.phase.session !== session) return;
    state.log.warn(`[machine-update] binary upload session ${session.sessionId} expired`);
    clearSession(state, session).catch((error: unknown) => {
      state.log.warn(`[machine-update] session cleanup failed: ${errorMessage(error)}`);
    });
  }, state.sessionTtlMs));
}

function replyFromJournalAfterWait(updatePort: MachineUpdatePort, requestedVersion: string | undefined) {
  const journal = updatePort.getUpdateJournal();
  if (isMatchingStagedJournal(journal, requestedVersion)) return restartOutcomeReply(updatePort.requestKeeperSafeRestart());
  if (journal.state === 'failed') {
    const outcome = isBinariesPendingReason(journal.reason) ? 'no-release' : 'failed';
    return outcomeReply(200, false, outcome, journal.reason ?? 'Release update failed.');
  }
  if (journal.state === 'running') return outcomeReply(409, false, 'busy', 'Another update is still running.');
  return outcomeReply(200, false, 'ineligible', 'Update did not stage a restartable build.');
}

async function applyOrJoinReleaseDownload(updatePort: MachineUpdatePort, status: UpdateStatus, requestedVersion: string | undefined) {
  if (status.applyRefusal?.reason === 'already-running') {
    await updatePort.whenIdle();
    return replyFromJournalAfterWait(updatePort, requestedVersion);
  }
  if (status.applyRefusal !== null && status.applyRefusal.reason !== 'already-staged') {
    return outcomeReply(200, false, 'ineligible', status.applyRefusal.message);
  }
  if (status.applyRefusal?.reason !== 'already-staged') {
    const applied = await updatePort.applyUpdate();
    if (!applied.ok && applied.reason === 'already-running') {
      await updatePort.whenIdle();
      return replyFromJournalAfterWait(updatePort, requestedVersion);
    }
    if (!applied.ok && applied.reason !== 'already-staged') {
      const outcome = isBinariesPendingReason(applied.reason) ? 'no-release' : 'failed';
      return outcomeReply(200, false, outcome, applied.message);
    }
  }
  return replyFromJournalAfterWait(updatePort, requestedVersion);
}

async function handleReleaseRequest(state: UpdateRouteState, body: ReturnType<typeof MachineUpdateReleaseRequest.parse>) {
  if (state.phase.kind !== 'idle') return outcomeReply(409, false, 'busy', 'Another update is already in progress on this machine.');
  state.phase = { kind: 'release-running' };
  try {
    const updatePort = state.options.update();
    if (isMatchingStagedJournal(updatePort.getUpdateJournal(), body.requestedVersion)) {
      return restartOutcomeReply(updatePort.requestKeeperSafeRestart());
    }
    const status = await updatePort.checkNow();
    if (isBinarySwitchFlavor(status.flavor) || status.flavor === 'homebrew') {
      return outcomeReply(200, false, 'ineligible', status.applyRefusal?.message ?? 'This install cannot be updated over the machine link.');
    }
    if (!status.updateAvailable && isTransientCheckFailureReason(status.reason)) {
      return outcomeReply(200, false, 'failed', 'Update check failed; try again shortly.');
    }
    if (body.requestedVersion !== undefined && (!status.latest || compareReleaseVersions(status.latest, body.requestedVersion) !== 0)) {
      return outcomeReply(200, false, 'no-release', `GitHub release ${status.latest ?? 'none'} does not match requested ${body.requestedVersion}.`);
    }
    if (!status.updateAvailable) return outcomeReply(200, false, 'no-release', 'No newer release is available yet.');
    return await applyOrJoinReleaseDownload(updatePort, status, body.requestedVersion);
  } finally {
    if (state.phase.kind === 'release-running') state.phase = { kind: 'idle' };
  }
}

async function handleBinaryPlanRequest(state: UpdateRouteState, home: LinkedHome, body: ReturnType<typeof MachineUpdateBinaryPlanRequest.parse>) {
  if (state.phase.kind === 'binary-ready' && isSameHome(state.phase.session.owner, home)) {
    await clearSession(state, state.phase.session);
  }
  if (state.phase.kind !== 'idle') return outcomeReply(409, false, 'busy', 'Another update is already in progress on this machine.');
  const updatePort = state.options.update();
  const executablePath = updatePort.standaloneExecutablePath();
  if (executablePath === null || !updatePort.isStandaloneBinaryInstall()) {
    return outcomeReply(200, false, 'ineligible', 'This machine is not eligible for binary updates over the machine link.');
  }
  if (body.platform !== state.platform || body.arch !== state.arch) {
    return outcomeReply(200, false, 'ineligible', `Platform mismatch: expected ${state.platform}/${state.arch}, got ${body.platform}/${body.arch}.`);
  }
  const invalidFile = validatePlanFiles(body.files, state.platform);
  if (invalidFile !== null) return outcomeReply(400, false, 'ineligible', invalidFile);
  state.phase = { kind: 'binary-planning' };
  try {
    const binDir = path.dirname(executablePath);
    const needed = await findNeededFiles(binDir, body.files);
    if (needed.length === 0 && isMatchingStagedJournal(updatePort.getUpdateJournal(), body.targetVersion)) {
      const outcome = updatePort.requestKeeperSafeRestart();
      const mappedOutcome: MachineUpdateOutcome = outcome === 'not-ready' ? 'failed' : outcome;
      return outcomeReply(200, false, mappedOutcome, outcome === 'waiting-for-idle' ? 'Update staged; waiting for active unkept sessions to finish before restarting.' : null);
    }
    const totalNeededBytes = needed.reduce((sum, file) => sum + file.sizeBytes, 0);
    if (!await hasDiskHeadroom(binDir, totalNeededBytes, state.marginBytes)) {
      return outcomeReply(507, false, 'failed', 'Not enough free disk space in the Glimmervoid binary directory.');
    }
    await cleanOrphanedIncomingDirs(binDir, state.log);
    const sessionId = crypto.randomUUID();
    const incomingDir = path.join(binDir, `${INCOMING_DIR_PREFIX}${sessionId}`);
    await fs.promises.mkdir(incomingDir, { mode: 0o700 });
    const session: ActiveBinarySession = {
      sessionId, owner: home, binDir, incomingDir, targetVersion: body.targetVersion,
      expectedByName: new Map(needed.map((file) => [file.fileName, file])),
      receivedNames: new Set(), ttlTimer: null,
    };
    state.phase = { kind: 'binary-ready', session };
    armSessionTtl(state, session);
    return { status: 200, body: { ok: true, sessionId, neededFiles: needed.map((file) => file.fileName) } };
  } finally {
    if (state.phase.kind === 'binary-planning') state.phase = { kind: 'idle' };
  }
}

function authorizeBinaryUpload(state: UpdateRouteState, request: Request, sessionId: string | null, fileName: string | null):
  | { ok: true; session: ActiveBinarySession; fileName: string; expected: MachineUpdateBinaryFileSpec }
  | { ok: false; status: number; body: object } {
  const home = linkedHomeOf(request, state.options.deviceIdOf(request));
  if (!state.options.isRemoteRequest(request) || home === null) return { ok: false, ...NOT_A_LINKED_HOME };
  const session = sessionOfPhase(state.phase);
  if (session === null || sessionId === null || session.sessionId !== sessionId || !isSameHome(session.owner, home)) {
    return { ok: false, ...outcomeReply(404, false, 'failed', 'Unknown or expired binary update session.') };
  }
  const expected = fileName === null ? undefined : session.expectedByName.get(fileName);
  if (expected === undefined || fileName === null) {
    return { ok: false, ...outcomeReply(400, false, 'ineligible', 'Unexpected binary file name for this update session.') };
  }
  if (state.phase.kind !== 'binary-ready') {
    return { ok: false, ...outcomeReply(409, false, 'busy', 'Another binary upload or commit is already running.') };
  }
  return { ok: true, session, fileName, expected };
}

async function handleBinaryUploadRequest(
  state: UpdateRouteState,
  request: Request,
  response: Response,
  sessionId: string | null,
  requestedFileName: string | null,
): Promise<void> {
  const checked = authorizeBinaryUpload(state, request, sessionId, requestedFileName);
  if (!checked.ok) {
    request.resume();
    sendJson(response, checked.status, checked.body);
    return;
  }
  const { session, fileName, expected } = checked;
  state.phase = { kind: 'binary-uploading', session };
  if (session.ttlTimer !== null) state.clearTimeoutFn(session.ttlTimer);
  session.ttlTimer = null;
  const savedPath = path.join(session.incomingDir, fileName);
  let disposalMode: 'keep' | 'drop-session' = 'keep';
  try {
    const streamOutcome = await streamRequestToFile({ req: request, savedPath, capBytes: expected.sizeBytes });
    if (!streamOutcome.ok) {
      if (streamOutcome.reason !== 'over-cap') disposalMode = 'drop-session';
      const status = UPLOAD_ERROR_STATUS[streamOutcome.reason];
      sendJson(response, status, outcomeReply(status, false, 'failed', `Binary stream failed: ${streamOutcome.reason}.`).body);
      return;
    }
    const actualHash = await sha256OfFile(savedPath);
    if (streamOutcome.sizeBytes !== expected.sizeBytes || actualHash !== expected.sha256) {
      await removeDirectoryQuietly(savedPath, state.log);
      session.receivedNames.delete(fileName);
      sendJson(response, 400, outcomeReply(400, false, 'failed', 'Uploaded binary failed size or SHA-256 verification.').body);
      return;
    }
    if (sessionOfPhase(state.phase) !== session) {
      await removeDirectoryQuietly(savedPath, state.log);
      sendJson(response, 409, outcomeReply(409, false, 'failed', 'Binary update session closed during upload.').body);
      return;
    }
    session.receivedNames.add(fileName);
    sendJson(response, 200, { ok: true, fileName, sizeBytes: streamOutcome.sizeBytes });
  } finally {
    if (state.phase.kind === 'binary-uploading' && state.phase.session === session) {
      if (disposalMode === 'drop-session') await clearSession(state, session);
      if (disposalMode === 'keep') {
        state.phase = { kind: 'binary-ready', session };
        armSessionTtl(state, session);
      }
    }
  }
}

async function handleBinaryCommitRequest(
  state: UpdateRouteState,
  home: LinkedHome,
  sessionId: string | null,
  body: ReturnType<typeof MachineUpdateBinaryCommitRequest.parse>,
) {
  const session = sessionOfPhase(state.phase);
  if (session === null || sessionId === null || session.sessionId !== sessionId || !isSameHome(session.owner, home)) {
    return outcomeReply(404, false, 'failed', 'Unknown or expired binary update session.');
  }
  if (state.phase.kind !== 'binary-ready') return outcomeReply(409, false, 'busy', 'Binary upload or commit is still in progress.');
  if (body.targetVersion !== session.targetVersion) return outcomeReply(400, false, 'failed', 'Target version does not match the planned update session.');
  for (const fileName of session.expectedByName.keys()) {
    if (!session.receivedNames.has(fileName)) return outcomeReply(400, false, 'failed', `Missing uploaded binary before commit: ${fileName}.`);
  }
  state.phase = { kind: 'binary-committing', session };
  if (session.ttlTimer !== null) state.clearTimeoutFn(session.ttlTimer);
  session.ttlTimer = null;
  try {
    const updatePort = state.options.update();
    const installed = await updatePort.installStagedBinaries({
      incomingDir: session.incomingDir,
      fileNames: [...session.expectedByName.keys()],
      targetVersion: session.targetVersion,
    });
    if (!installed.ok) {
      if (installed.reason === 'already-running') return outcomeReply(409, false, 'busy', installed.message);
      return outcomeReply(200, false, 'failed', installed.message);
    }
    return restartOutcomeReply(updatePort.requestKeeperSafeRestart());
  } finally {
    await clearSession(state, session);
  }
}

function mountMachineUpdateRoutes(app: Express, options: MachineUpdateRoutesOptions): { stop(): void } {
  const state: UpdateRouteState = {
    options,
    platform: options.platform ?? process.platform,
    arch: options.arch ?? process.arch,
    marginBytes: options.diskHeadroomMarginBytes ?? DISK_HEADROOM_MARGIN_BYTES,
    sessionTtlMs: options.sessionTtlMs ?? BINARY_SESSION_TTL_MS,
    setTimeoutFn: options.setTimeoutFn ?? DEFAULT_TIMER_FNS.setTimeoutFn,
    clearTimeoutFn: options.clearTimeoutFn ?? DEFAULT_TIMER_FNS.clearTimeoutFn,
    log: options.log ?? console,
    phase: { kind: 'idle' },
  };
  app.post(MACHINE_UPDATE_RELEASE_ROUTE, (request, response, next) => {
    options.answerHome(request, response, MachineUpdateReleaseRequest, (_home, body) => handleReleaseRequest(state, body)).catch(next);
  });
  app.post(MACHINE_UPDATE_BINARY_PLAN_ROUTE, (request, response, next) => {
    options.answerHome(request, response, MachineUpdateBinaryPlanRequest, (home, body) => handleBinaryPlanRequest(state, home, body)).catch(next);
  });
  app.use(MACHINE_UPDATE_BINARY_UPLOAD_ROUTE, (request, response, next) => {
    if (request.method !== 'PUT') {
      next();
      return;
    }
    const matched = BINARY_UPLOAD_PATH_RE.exec(request.path);
    if (matched === null) {
      next();
      return;
    }
    handleBinaryUploadRequest(state, request, response, decodeRouteSegment(matched[1]), decodeRouteSegment(matched[2])).catch(next);
  });
  app.post(`${MACHINE_UPDATE_BINARY_UPLOAD_ROUTE}/:sessionId${MACHINE_UPDATE_BINARY_COMMIT_SUFFIX}`, (request, response, next) => {
    options.answerHome(request, response, MachineUpdateBinaryCommitRequest, (home, body) => handleBinaryCommitRequest(state, home, routeParamText(request.params.sessionId), body)).catch(next);
  });
  return {
    stop(): void {
      if (state.phase.kind !== 'binary-ready' && state.phase.kind !== 'binary-uploading') return;
      clearSession(state, state.phase.session).catch((error: unknown) => {
        state.log.warn(`[machine-update] stop cleanup failed: ${errorMessage(error)}`);
      });
    },
  };
}

export { mountMachineUpdateRoutes, sha256OfFile };
export type { MachineUpdatePort };
