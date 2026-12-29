import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { UpdateDownloadReport, UpdateJournal as UpdateJournalSchema } from '../shared/contracts/update-journal.ts';
import type { UpdateChannel, UpdateJournal, UpdateStepId } from '../shared/contracts/update-journal.ts';
import { execFileAsync } from './child-process-safe.ts';
import { saveInstallRecord } from './install-report.ts';
import type { InstallRecord } from './install-report.ts';
import type { UpdateFailureKind } from './core/update-apply-core.ts';
import crypto from 'node:crypto';
import {
  appendTail, beginRun, beginStep, decideFastForward, decideNpmGlobalLayout, decidePreflight,
  FAILURE_KIND_BY_MERGE_OUTCOME, failRun, finishStep, idleJournal, interruptedDisplayJournal,
  isTargetAlreadyStaged, lowPriorityCommand, markDiscarded, markInterrupted, markStaged, markSucceeded,
  planHandOffRenames, planSteps, PREVIOUS_DEPENDENCIES_BACKUP_NAME, PREVIOUS_DIST_BACKUP_NAME,
  QUARANTINED_DEPENDENCIES_NAME, QUARANTINED_DIST_NAME, retireAtBoot, updateFailureKind, withFailureKind,
} from './core/update-apply-core.ts';
import { STANDALONE_BINARY_PATH } from '../shared/contracts/control-messages.ts';
import type { PreflightDecision, RenameOperation } from './core/update-apply-core.ts';
import { BINARY_UPDATER_NAME, decideInstallFlavor, installerFileName, installerUrl, isBinarySwitchFlavor } from './core/update-core.ts';
import { decideRestartStrategy } from './core/restart-strategy.ts';
import { compareReleaseVersions } from '../shared/build-channel.ts';
import { shippedProgramFileNames } from './core/runtime-paths.ts';
import type { GitWorkspaceInstance } from './git/git-workspace.ts';
import { runCommand as execCommand, runGit } from './git/git-exec.ts';
import type { CommandResult } from './git/git-exec.ts';
import { createJsonStateWriter, writeJsonAtomic } from './json-file.ts';
import { isMissingFileError } from '../shared/text.ts';
import { isRecord } from '../shared/coerce.ts';
import { probeBranchAndUpstream, standaloneExecutableRealpath } from './update-check.ts';
import { makeProgramsReplaceable, removeReplacedPrograms } from './replaceable-programs.ts';
import type { ReplaceablePrograms } from './replaceable-programs.ts';
import { BEFORE_HAND_OFF_CAP_MS } from './server-lifecycle.ts';
import type { UpdateStatus } from './backend/backend-update.ts';
import { clock as timeClock } from '../shared/clock.ts';

const RETIRED_UPDATE_CHANNELS = new Set(['experimental', 'main']);
const FETCH_TIMEOUT_MS = 60_000;
const HANDOFF_QUEUE_ADMISSION_TIMEOUT_MS = 30_000;
const MERGE_COMMAND_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const BUILD_TIMEOUT_MS = 10 * 60_000;
const HANDOFF_REBUILD_BUDGET_MS = BEFORE_HAND_OFF_CAP_MS - 60_000;
const VERIFY_TIMEOUT_MS = 60_000;
const COMMAND_MAX_BUFFER = 16 * 1024 * 1024;
const RESTORE_MARKER_NAME = 'restore.json';
const RELEASE_VERSION_LINE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

type UpdateFileSystem = Pick<typeof fs.promises, 'access' | 'appendFile' | 'mkdir' | 'mkdtemp' | 'readFile' | 'rename' | 'rm' | 'symlink' | 'writeFile'>;
type RunCommand = typeof execFileAsync;
type UpdateGitWorkspace = Pick<GitWorkspaceInstance, 'fetchOrigin' | 'mergeFastForwardTo' | 'probeWorktreeDirty' | 'removeWorktreeByPath' | 'resetKeepTo' | 'stageDetachedWorktree'>;
interface UpdateApplyDependencies {
  installRecordPath?: string; reportDownload?: (report: UpdateDownloadReport) => void; gitWorkspace: UpdateGitWorkspace;
  runCommand?: RunCommand; fsPromises?: UpdateFileSystem; packageRoot: string; journalPath: string;
  getUpdateStatus: () => UpdateStatus | null; getUpdateChannel: () => UpdateChannel;
  broadcastControl: (message: Record<string, unknown>) => void; logger: Pick<Console, 'log' | 'warn'>;
  clock?: () => number; platform?: NodeJS.Platform; fetchFn?: typeof fetch; env?: NodeJS.ProcessEnv; standaloneExecutablePath?: string | null;
}
interface UpdateApplyOutcome { ok: boolean; reason: string | null; message: string; }
interface ListeningServer { listening: boolean; once(event: 'listening', listener: () => void): unknown; removeListener(event: 'listening', listener: () => void): unknown; }
interface CloneStagedDescriptor { state: 'staged'; kind: 'clone'; fromSha: string; targetSha: string; lockfileChanged: boolean; stagingPath: string; journal: UpdateJournal; }
interface BinaryStagedDescriptor { state: 'staged'; kind: 'binary'; journal: UpdateJournal; }
type StagedDescriptor = BinaryStagedDescriptor | CloneStagedDescriptor;
interface CheckoutTargetProbe { fastForward: PreflightDecision; lockfileChanged: boolean; }
interface StagingRebuild { failure: string | null; hasOwnDependencies: boolean; }
interface CommandOutcome { ok: boolean; output: string; reason: string | null; }
interface StagedBinariesInstallInput { incomingDir: string; fileNames: readonly string[]; targetVersion: string; }
interface PersistedJournalRead { journal: UpdateJournal; wasPersisted: boolean; }
interface BinarySwapHandle { cleanup(): Promise<void>; rollback(): Promise<void>; }
interface UpdateApplyLane {
  applyUpdate(): Promise<UpdateApplyOutcome>; installStagedBinaries(input: StagedBinariesInstallInput): Promise<UpdateApplyOutcome>;
  standaloneExecutablePath(): string | null; isStandaloneBinaryInstall(): boolean; getJournal(): UpdateJournal; isSupervised(): boolean;
  getBinaryUpdaterPath(): string | null; probeBinaryUpdater(): Promise<string | null>; handOffStagedUpdate(): Promise<void>;
  isRestartRequested(): boolean; noteRestartRequested(): void; startAfterListening(httpServer: ListeningServer): void;
  stop(): Promise<void>; whenIdle(): Promise<void>;
}

function preflightStagedBinaries(executablePath: string | null, isRestartRequested: boolean, fileNames: readonly string[], targetVersion: string, platform: NodeJS.Platform): UpdateApplyOutcome | null {
  if (!executablePath) return refusal('not-binary', 'This Glimmervoid is not running as a standalone binary.');
  if (decideInstallFlavor({ standaloneExecutablePath: executablePath }).flavor !== 'binary') return refusal('unsupported-flavor', 'Glimmervoid was installed with Homebrew. Run brew upgrade glimmervoid, then restart Glimmervoid.');
  if (isRestartRequested) return refusal('restart-requested', 'Wait for the requested restart to finish.');
  if (!RELEASE_VERSION_LINE.test(targetVersion)) return refusal('invalid-target-version', `Invalid target release version: ${targetVersion}`);
  const invalidName = validateStagedFileNames(fileNames, platform);
  return invalidName === null ? null : refusal('invalid-binary', invalidName);
}

function validateStagedFileNames(fileNames: readonly string[], platform: NodeJS.Platform): string | null {
  const allowed = new Set(shippedProgramFileNames(platform));
  const seen = new Set<string>();
  for (const fileName of fileNames) {
    if (path.basename(fileName) !== fileName || !allowed.has(fileName)) return `disallowed binary filename: ${fileName}`;
    if (seen.has(fileName)) return `duplicate binary filename: ${fileName}`;
    seen.add(fileName);
  }
  return null;
}

async function backupExistingFile(targetPath: string, backupPath: string): Promise<boolean> {
  try { await fs.promises.access(targetPath); } catch { return false; }
  try { await fs.promises.link(targetPath, backupPath); } catch { await fs.promises.copyFile(targetPath, backupPath); }
  return true;
}

async function restorePosixRecords(records: readonly { targetPath: string; backupPath: string | null }[]): Promise<void> {
  const outcomes = await Promise.allSettled([...records].reverse().map((record) => (
    record.backupPath !== null ? fs.promises.rename(record.backupPath, record.targetPath) : fs.promises.rm(record.targetPath, { force: true })
  )));
  const failure = outcomes.find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
}

async function swapPosixBinaries(executableDirectory: string, incomingDir: string, fileNames: readonly string[]): Promise<BinarySwapHandle> {
  const runId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const records: { targetPath: string; backupPath: string | null }[] = [];
  const rollback = (): Promise<void> => restorePosixRecords(records);
  try {
    for (const fileName of fileNames) {
      const incomingPath = path.join(incomingDir, fileName);
      const targetPath = path.join(executableDirectory, fileName);
      const backupPath = path.join(executableDirectory, `${fileName}.backup-${runId}`);
      await fs.promises.chmod(incomingPath, 0o755);
      const hadExisting = await backupExistingFile(targetPath, backupPath);
      await fs.promises.rename(incomingPath, targetPath);
      records.push({ targetPath, backupPath: hadExisting ? backupPath : null });
    }
  } catch (error) {
    await rollback();
    throw error;
  }
  return {
    cleanup: async () => { await Promise.allSettled(records.flatMap((record) => (record.backupPath ? [fs.promises.rm(record.backupPath, { force: true })] : []))); },
    rollback,
  };
}

async function swapWindowsBinaries(executableDirectory: string, incomingDir: string, fileNames: readonly string[]): Promise<BinarySwapHandle> {
  const existingNames = new Set((await fs.promises.readdir(executableDirectory).catch((): string[] => [])).map((name) => name.toLowerCase()));
  const replaceable = await makeProgramsReplaceable(executableDirectory);
  const addedPaths: string[] = [];
  const rollback = async (): Promise<void> => {
    await replaceable.restore();
    await Promise.allSettled(addedPaths.map((addedPath) => fs.promises.rm(addedPath, { force: true })));
  };
  try {
    for (const fileName of fileNames) {
      const targetPath = path.join(executableDirectory, fileName);
      await fs.promises.rename(path.join(incomingDir, fileName), targetPath);
      if (!existingNames.has(fileName.toLowerCase())) addedPaths.push(targetPath);
    }
  } catch (error) {
    await rollback();
    throw error;
  }
  return { cleanup: async () => {}, rollback };
}

async function swapStagedBinaries({ executableDirectory, incomingDir, fileNames, isWindows }: {
  executableDirectory: string; incomingDir: string; fileNames: readonly string[]; isWindows: boolean;
}): Promise<BinarySwapHandle> {
  if (fileNames.length === 0) return { cleanup: async () => {}, rollback: async () => {} };
  return isWindows ? swapWindowsBinaries(executableDirectory, incomingDir, fileNames) : swapPosixBinaries(executableDirectory, incomingDir, fileNames);
}

async function isFolderPresent(fsPromises: UpdateFileSystem, folder: string): Promise<boolean> {
  try { await fsPromises.access(folder); return true; } catch { return false; }
}

async function hasRestoreMarkerFile(fsPromises: UpdateFileSystem, updatePath: string): Promise<boolean> {
  try { await fsPromises.readFile(path.join(updatePath, RESTORE_MARKER_NAME), 'utf8'); return true; } catch { return false; }
}

async function reverseRenamesWith(fsPromises: UpdateFileSystem, reversals: RenameOperation[]): Promise<RenameOperation[]> {
  const failed: RenameOperation[] = [];
  for (const reversal of reversals) {
    try { await fsPromises.rename(reversal.from, reversal.to); } catch { failed.push(reversal); }
  }
  return failed;
}

async function noteRestoreMarkerAt(fsPromises: UpdateFileSystem, updatePath: string, failedReversals: RenameOperation[]): Promise<string> {
  if (failedReversals.length === 0) return '';
  const restore = failedReversals.map((operation) => ({
    from: operation.artifact === 'node_modules' ? PREVIOUS_DEPENDENCIES_BACKUP_NAME : PREVIOUS_DIST_BACKUP_NAME,
    to: operation.artifact,
  }));
  try {
    await writeJsonAtomic(path.join(updatePath, RESTORE_MARKER_NAME), { restore }, { fsPromises, mkdir: true });
    return '';
  } catch (error) {
    return `; restore marker unwritten: ${errorText(error)}`;
  }
}

function errorText(error: unknown): string {
  const commandError = error as { stdout?: unknown; stderr?: unknown; message?: unknown } | null;
  return String(commandError?.stderr || commandError?.stdout || commandError?.message || error || 'command failed').trim();
}

function appendStepOutput(journal: UpdateJournal, stepId: UpdateStepId, output: string): UpdateJournal {
  if (!output) return journal;
  return {
    ...journal,
    steps: journal.steps.map((step) => step.id === stepId
      ? { ...step, outputTail: appendTail(step.outputTail, output) }
      : step),
  };
}

function refusal(reason: string, message: string): UpdateApplyOutcome {
  return { ok: false, reason, message };
}

function createUpdateApplyLane(dependencies: UpdateApplyDependencies): UpdateApplyLane {
  const runCommand = dependencies.runCommand || execFileAsync;
  const fsPromises = dependencies.fsPromises || fs.promises;
  const clock = dependencies.clock || (() => timeClock.nowMs());
  const updatePath = path.join(dependencies.packageRoot, '.glimmervoid', 'update');
  const stagingPath = path.join(updatePath, 'next');
  const newerStagingPath = path.join(updatePath, 'next-newer');
  const npmGlobalLayout = decideNpmGlobalLayout(dependencies.packageRoot);
  const standaloneExecutablePath = dependencies.standaloneExecutablePath === undefined
    ? standaloneExecutableRealpath()
    : dependencies.standaloneExecutablePath;
  let knownBinaryUpdaterPath: string | null = null;

  function isWindows(): boolean {
    return (dependencies.platform || process.platform) === 'win32';
  }

  function binaryUpdaterPathBeside(executablePath: string): string {
    const updaterFileName = isWindows() ? `${BINARY_UPDATER_NAME}.exe` : BINARY_UPDATER_NAME;
    return path.join(path.dirname(executablePath), updaterFileName);
  }

  let journal = idleJournal(dependencies.getUpdateChannel());
  let stagedDescriptor: StagedDescriptor | null = null;
  let runPhase: 'idle' | 'downloading' | 'handing-off' = 'idle';
  let download: { startedAtMs: number; targetVersion: string | null; hadWaiting: boolean; failureKind: UpdateFailureKind } | null = null;
  const downloadAttemptsByVersion = new Map<string, number>();
  let restartRequested = false;
  let activeRun: Promise<unknown> = Promise.resolve();
  let bootRun: Promise<void> = Promise.resolve();
  let pendingListeningServer: ListeningServer | null = null;
  let pendingListeningStart: (() => void) | null = null;
  let persistenceFailure: unknown = null;
  const journalWriter = createJsonStateWriter({
    filePath: dependencies.journalPath,
    fsPromises,
    warn: (error) => {
      persistenceFailure = error;
      dependencies.logger.warn(`[update] journal write failed: ${errorText(error)}`);
    },
  });

  function getJournal(): UpdateJournal {
    return structuredClone(journal);
  }

  function isSupervised(): boolean {
    return decideRestartStrategy(dependencies.env ?? process.env) === 'exit-for-supervisor';
  }

  async function publish(nextJournal: UpdateJournal, failOnWrite = true): Promise<void> {
    journal = nextJournal;
    persistenceFailure = null;
    await journalWriter.write(journal, () => JSON.stringify(journal, null, 2));
    dependencies.broadcastControl({ type: 'update-progress', journal: getJournal() });
    if (!failOnWrite || persistenceFailure === null) return;
    throw new Error(`journal-write-failed: ${errorText(persistenceFailure)}`);
  }

  function commandOutcome(result: CommandResult): CommandOutcome {
    if (result.ok) return { ok: true, output: [result.out, result.stderr].filter(Boolean).join('\n'), reason: null };
    return { ok: false, output: errorText(result.error), reason: errorText(result.error) };
  }

  async function command(file: string, args: string[], cwd: string, timeout: number): Promise<CommandOutcome> {
    return commandOutcome(await execCommand(file, args, { cwd, timeoutMs: timeout, maxBuffer: COMMAND_MAX_BUFFER, trim: false, execFileFn: runCommand }));
  }

  async function gitCommand(args: string[], cwd = dependencies.packageRoot): Promise<CommandOutcome> {
    return commandOutcome(await runGit(args, { cwd, timeoutMs: FETCH_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BUFFER, trim: false, execFileFn: runCommand }));
  }

  async function runWorkspaceStep(stepId: UpdateStepId, run: () => Promise<{ ok: boolean; out: string; err?: string }>): Promise<void> {
    await publishRun((current) => beginStep(current, { stepId, now: clock() }));
    const outcome = await run();
    assertStillDownloading();
    journal = appendStepOutput(journal, stepId, [outcome.out, outcome.err].filter(Boolean).join('\n'));
    if (!outcome.ok) throw new Error(outcome.err || `${stepId} failed`);
    await publishRun((current) => finishStep(current, { stepId, now: clock() }));
  }

  async function runCommandStep(stepId: UpdateStepId, file: string, args: string[], cwd: string, timeout: number): Promise<void> {
    await publishRun((current) => beginStep(current, { stepId, now: clock() }));
    const throttled = lowPriorityCommand({ file, args, platform: dependencies.platform || process.platform });
    const outcome = await command(throttled.file, throttled.args, cwd, timeout);
    assertStillDownloading();
    journal = appendStepOutput(journal, stepId, outcome.output);
    if (!outcome.ok) throw new Error(outcome.reason || `${stepId} failed`);
    await publishRun((current) => finishStep(current, { stepId, now: clock() }));
  }

  function replaceRemainingStepPlan(lockfileChanged: boolean): UpdateJournal {
    const priorSteps = new Map(journal.steps.map((step) => [step.id, step]));
    return {
      ...journal,
      steps: planSteps({ lockfileChanged }).map((id) => priorSteps.get(id) || {
        id,
        status: 'pending',
        startedAt: null,
        finishedAt: null,
        outputTail: [],
      }),
    };
  }

  async function publishBegunRun(facts: Parameters<typeof beginRun>[1]): Promise<void> {
    assertStillDownloading();
    download = { startedAtMs: facts.now, targetVersion: facts.toVersion, hadWaiting: stagedDescriptor !== null, failureKind: 'other' };
    await publish(beginRun(journal, facts));
  }

  function reportDownloadEnd(outcome: UpdateApplyOutcome): void {
    const ended = download;
    download = null;
    if (!ended?.targetVersion || runPhase !== 'downloading') return;
    const attempt = (downloadAttemptsByVersion.get(ended.targetVersion) ?? 0) + 1;
    downloadAttemptsByVersion.set(ended.targetVersion, attempt);
    const report = UpdateDownloadReport.safeParse({
      target_version: ended.targetVersion,
      outcome: outcome.ok ? 'ready' : 'failed',
      failure_kind: outcome.ok ? 'none' : ended.failureKind,
      duration_ms: Math.max(0, Math.round(clock() - ended.startedAtMs)),
      attempt,
      replaced_waiting: outcome.ok && ended.hadWaiting,
      kept_waiting: !outcome.ok && ended.hadWaiting,
    });
    if (report.success) dependencies.reportDownload?.(report.data);
  }

  let installRecord: InstallRecord | null = null;

  async function recordInstall(record: InstallRecord): Promise<void> {
    installRecord = record;
    if (!dependencies.installRecordPath) return;
    try {
      await saveInstallRecord(dependencies.installRecordPath, record);
    } catch (error) {
      dependencies.logger.warn(`[update] could not record the install for reporting: ${errorText(error)}`);
    }
  }

  async function recordReady(staged: UpdateJournal): Promise<void> {
    if (!staged.toVersion) return;
    await recordInstall({ v: 1, id: crypto.randomUUID(), targetVersion: staged.toVersion, readyAtMs: staged.finishedAt ?? clock() });
  }

  async function recordHandedOff(failureKind?: UpdateFailureKind): Promise<void> {
    if (!installRecord) return;
    await recordInstall({ ...installRecord, handedOffAtMs: clock(), ...(failureKind ? { failureKind } : {}) });
  }

  function noteDownloadFailure(error: unknown): void {
    if (download) download.failureKind = updateFailureKind(error, journal.activeStep);
  }

  async function endFailedRun(reason: string, message = reason): Promise<UpdateApplyOutcome> {
    if (runPhase !== 'downloading') return refusal(reason, message);
    if (!stagedDescriptor) {
      await publish(failRun(journal, { reason, now: clock() }), false);
      return refusal(reason, message);
    }
    dependencies.logger.warn(`[update] the newer update did not download (${reason}); ${stagedDescriptor.journal.toVersion} is still ready`);
    await publish(stagedDescriptor.journal, false);
    return refusal(reason, message);
  }

  async function publishStaged(descriptor: StagedDescriptor): Promise<void> {
    assertStillDownloading();
    const replaced = stagedDescriptor;
    stagedDescriptor = descriptor;
    try {
      await publish(descriptor.journal);
      await recordReady(descriptor.journal);
    } catch (error) {
      if (runPhase === 'downloading') stagedDescriptor = replaced;
      throw error;
    }
  }

  async function failAndClean(runStagingPath: string, reason: string, message = reason): Promise<UpdateApplyOutcome> {
    if (runPhase === 'downloading') {
      await dependencies.gitWorkspace.removeWorktreeByPath({ projectPath: dependencies.packageRoot, cause: 'update-apply', cwd: runStagingPath });
    }
    return endFailedRun(reason, message);
  }

  async function removeReplacedStaging(replacedStagingPath: string): Promise<void> {
    try {
      await dependencies.gitWorkspace.removeWorktreeByPath({ projectPath: dependencies.packageRoot, cause: 'update-apply', cwd: replacedStagingPath });
    } catch (error) {
      dependencies.logger.warn(`[update] could not remove the replaced download at ${replacedStagingPath}: ${errorText(error)}`);
    }
  }

  function assertStillDownloading(): void {
    if (runPhase !== 'downloading') throw new Error('the restart began before this update finished downloading');
  }

  async function publishRun(advance: (current: UpdateJournal) => UpdateJournal): Promise<void> {
    assertStillDownloading();
    await publish(advance(journal));
  }

  async function removeStagingFolders(options: { admissionTimeoutMs?: number } = {}): Promise<{ admissionRefused: boolean }> {
    const removals: { admissionRefused?: boolean }[] = [];
    for (const folder of [stagingPath, newerStagingPath]) {
      if (folder === newerStagingPath && !await isFolderPresent(fsPromises, folder)) continue;
      removals.push(await dependencies.gitWorkspace.removeWorktreeByPath({ projectPath: dependencies.packageRoot, cause: 'update-apply', cwd: folder, ...options }));
    }
    return { admissionRefused: removals.some((removal) => removal?.admissionRefused === true) };
  }

  async function probeCheckoutAgainstTarget(headSha: string, targetSha: string): Promise<CheckoutTargetProbe> {
    const fastForwardProbe = await gitCommand(['merge-base', '--is-ancestor', headSha, targetSha]);
    const alreadyCheckedOutProbe = fastForwardProbe.ok
      ? null
      : await gitCommand(['merge-base', '--is-ancestor', targetSha, headSha]);
    const fastForward = decideFastForward({
      canFastForward: fastForwardProbe.ok,
      isTargetAncestorOfHead: alreadyCheckedOutProbe?.ok === true,
    });
    if (!fastForward.ok) return { fastForward, lockfileChanged: false };
    return { fastForward, lockfileChanged: await hasLockfileChanged(headSha, targetSha) };
  }

  async function hasLockfileChanged(fromSha: string, toSha: string): Promise<boolean> {
    const lockfileDiff = await gitCommand(['diff', '--name-only', `${fromSha}..${toSha}`, '--', 'package-lock.json']);
    if (!lockfileDiff.ok) throw new Error(`lockfile-check-failed: ${lockfileDiff.reason}`);
    return lockfileDiff.output.split(/\r?\n/).some((name) => name.trim() === 'package-lock.json');
  }

  async function stageUpdate(): Promise<UpdateApplyOutcome> {
    const status = dependencies.getUpdateStatus();
    const channel = dependencies.getUpdateChannel();
    if (!status) return refusal('missing-update-status', 'Check for updates before applying one.');
    if (restartRequested) return refusal('restart-requested', 'Wait for the requested restart to finish.');
    if (isTargetAlreadyStaged({ journalState: journal.state, stagedVersion: journal.toVersion, targetVersion: status.latest })) {
      return refusal('already-staged', 'Restart to apply the staged update.');
    }
    if (isBinarySwitchFlavor(status.flavor)) return installStandaloneBinary(status, channel);
    if (standaloneExecutablePath) return stageBinaryUpdate(status, channel, standaloneExecutablePath);
    const tree = await dependencies.gitWorkspace.probeWorktreeDirty({
      projectPath: dependencies.packageRoot,
      cwd: dependencies.packageRoot,
    });
    const checkout = await probeBranchAndUpstream(async (args) => {
      const probe = await gitCommand(args);
      return { ok: probe.ok, out: probe.output.trim() };
    });
    const decision = decidePreflight({
      flavor: status.flavor,
      platform: dependencies.platform || process.platform,
      statusChannel: status.channel,
      configuredChannel: channel,
      updateAvailable: status.updateAvailable,
      isTreeClean: tree.ok && !tree.dirty,
      branch: checkout.branch,
      upstream: checkout.upstream,
      statusBranch: status.installedBranch,
      statusUpstream: status.upstream,
      headSha: tree.headSha,
      targetSha: status.latestSha,
      journalState: journal.state,
      restartRequested,
      targetVersion: status.latest,
      stagedVersion: journal.toVersion,
    });
    if (!decision.ok) return refusal(decision.reason, decision.message);
    if (!tree.headSha || !status.latestSha) return refusal('missing-target-sha', 'The target sha is unknown. Check for updates again.');

    const replacedStagingPath = stagedDescriptor?.kind === 'clone' ? stagedDescriptor.stagingPath : null;
    const runStagingPath = replacedStagingPath === stagingPath ? newerStagingPath : stagingPath;
    try {
      await publishBegunRun({
        stepIds: ['fetch', 'stage'],
        fromSha: status.currentSha,
        toSha: status.latestSha,
        toVersion: status.latest,
        channel,
        now: clock(),
      });
      await fsPromises.mkdir(updatePath, { recursive: true });
      await runWorkspaceStep('fetch', () => dependencies.gitWorkspace.fetchOrigin({
        projectPath: dependencies.packageRoot,
        timeoutMs: FETCH_TIMEOUT_MS,
      }));
      const checkoutProbe = await probeCheckoutAgainstTarget(tree.headSha, status.latestSha);
      if (!checkoutProbe.fastForward.ok) {
        noteDownloadFailure(withFailureKind('checkout-changed', checkoutProbe.fastForward.reason));
        return failAndClean(runStagingPath, checkoutProbe.fastForward.reason, checkoutProbe.fastForward.message);
      }
      const lockfileChanged = checkoutProbe.lockfileChanged;
      await runWorkspaceStep('stage', () => dependencies.gitWorkspace.stageDetachedWorktree({
        projectPath: dependencies.packageRoot,
        worktreePath: runStagingPath,
        sha: status.latestSha || undefined,
        owner: 'lane:update-apply',
      }));
      await publishRun(() => replaceRemainingStepPlan(lockfileChanged));
      if (lockfileChanged) {
        await runCommandStep('install', 'npm', ['ci'], runStagingPath, INSTALL_TIMEOUT_MS);
        await publishRun((current) => beginStep(current, { stepId: 'build', now: clock() }));
        await publishRun((current) => finishStep(current, { stepId: 'build', now: clock() }));
      }
      if (!lockfileChanged) {
        await publishRun((current) => beginStep(current, { stepId: 'link-deps', now: clock() }));
        await fsPromises.symlink(path.join(dependencies.packageRoot, 'node_modules'), path.join(runStagingPath, 'node_modules'), 'dir');
        await publishRun((current) => finishStep(current, { stepId: 'link-deps', now: clock() }));
        await runCommandStep('build', 'npm', ['run', 'build'], runStagingPath, BUILD_TIMEOUT_MS);
      }
      await publishStaged({
        state: 'staged',
        kind: 'clone',
        fromSha: tree.headSha,
        targetSha: status.latestSha,
        lockfileChanged,
        stagingPath: runStagingPath,
        journal: markStaged(journal, { now: clock() }),
      });
      if (replacedStagingPath) await removeReplacedStaging(replacedStagingPath);
      dependencies.logger.log(`[update] staged ${status.latestSha}`);
      return { ok: true, reason: null, message: 'Update staged. Restart to apply it.' };
    } catch (error) {
      noteDownloadFailure(error);
      return failAndClean(runStagingPath, errorText(error));
    }
  }

  function runSerializedDownload(stage: () => Promise<UpdateApplyOutcome>): Promise<UpdateApplyOutcome> {
    if (runPhase !== 'idle') return Promise.resolve(refusal('already-running', 'Wait for the current update to finish.'));
    runPhase = 'downloading';
    const run = bootRun.then(stage).then((outcome) => {
      reportDownloadEnd(outcome);
      return outcome;
    }).finally(() => { if (runPhase === 'downloading') runPhase = 'idle'; });
    activeRun = run;
    return run;
  }

  function applyUpdate(): Promise<UpdateApplyOutcome> { return runSerializedDownload(stageUpdate); }

  async function stagePushedBinaries({ incomingDir, fileNames, targetVersion }: StagedBinariesInstallInput): Promise<UpdateApplyOutcome> {
    const preflightFailure = preflightStagedBinaries(standaloneExecutablePath, restartRequested, fileNames, targetVersion, dependencies.platform || process.platform);
    if (preflightFailure !== null || standaloneExecutablePath === null) return preflightFailure ?? refusal('not-binary', 'Not a standalone binary.');
    const executableDirectory = path.dirname(standaloneExecutablePath);
    let swapHandle: BinarySwapHandle | null = null;
    try {
      await publishBegunRun({ stepIds: ['install'], fromSha: null, toSha: null, toVersion: targetVersion, channel: dependencies.getUpdateChannel(), now: clock() });
      await publishRun((current) => beginStep(current, { stepId: 'install', now: clock() }));
      swapHandle = await swapStagedBinaries({ executableDirectory, incomingDir, fileNames, isWindows: isWindows() });
      const versionOutput = await runInstallCommand(standaloneExecutablePath, ['--version'], executableDirectory, VERIFY_TIMEOUT_MS);
      const installedVersion = versionOutput.split(/\r?\n/).map((line) => line.trim()).find((line) => RELEASE_VERSION_LINE.test(line)) ?? '';
      if (!installedVersion || compareReleaseVersions(installedVersion, targetVersion) < 0) {
        throw new Error(`pushed binary verification failed: reported ${installedVersion || 'no version'}, expected >= ${targetVersion}`);
      }
      await publishRun((current) => finishStep(current, { stepId: 'install', now: clock() }));
      await publishStaged({ state: 'staged', kind: 'binary', journal: markStaged(journal, { now: clock() }) });
      const completedSwap = swapHandle;
      swapHandle = null;
      await completedSwap.cleanup().catch((cleanupError) => dependencies.logger.warn(`[update] backup cleanup failed in ${executableDirectory}: ${errorText(cleanupError)}`));
      dependencies.logger.log(`[update] installed pushed binaries (${fileNames.join(', ') || 'already current'}) for ${installedVersion} at ${standaloneExecutablePath}`);
      return { ok: true, reason: null, message: 'Update installed. Restart to apply it.' };
    } catch (error) {
      await swapHandle?.rollback().catch((restoreError) => dependencies.logger.warn(`[update] rollback failed in ${executableDirectory}: ${errorText(restoreError)}`));
      noteDownloadFailure(error);
      return endFailedRun(errorText(error));
    }
  }

  function installStagedBinaries(input: StagedBinariesInstallInput): Promise<UpdateApplyOutcome> {
    return runSerializedDownload(() => stagePushedBinaries(input));
  }

  async function downloadInstaller(url: string, installerPath: string): Promise<void> {
    const response = await (dependencies.fetchFn ?? fetch)(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw withFailureKind(response.status < 500 ? 'release-missing' : 'network', `installer-download-failed: ${url} answered HTTP ${response.status}`);
    await fsPromises.writeFile(installerPath, await response.text(), { mode: 0o700 });
  }

  async function runInstaller(targetVersion: string, platform: NodeJS.Platform): Promise<void> {
    const installerFolder = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-installer-'));
    try {
      const installerPath = path.join(installerFolder, installerFileName(platform));
      await downloadInstaller(installerUrl(targetVersion, platform), installerPath);
      const installer = platform === 'win32'
        ? { file: 'powershell', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installerPath] }
        : { file: 'sh', args: [installerPath] };
      await runInstallCommand(installer.file, installer.args, installerFolder, INSTALL_TIMEOUT_MS);
    } finally {
      await fsPromises.rm(installerFolder, { recursive: true, force: true });
    }
  }

  async function installStandaloneBinary(status: UpdateStatus, channel: UpdateChannel): Promise<UpdateApplyOutcome> {
    const platform = dependencies.platform || process.platform;
    const decision = decidePreflight({
      flavor: status.flavor,
      platform,
      statusChannel: status.channel,
      configuredChannel: channel,
      updateAvailable: status.updateAvailable,
      isTreeClean: false,
      branch: null,
      upstream: null,
      statusBranch: null,
      statusUpstream: null,
      headSha: null,
      targetSha: null,
      journalState: journal.state,
      restartRequested,
      isSupervised: isSupervised(),
      targetVersion: status.latest,
      stagedVersion: journal.toVersion,
    });
    if (!decision.ok) return refusal(decision.reason, decision.message);
    if (!status.latest) return refusal('missing-target-version', 'The target version is unknown. Check for updates again.');
    const targetVersion = status.latest;
    try {
      await publishBegunRun({
        stepIds: ['install'],
        fromSha: status.currentSha,
        toSha: null,
        toVersion: targetVersion,
        channel,
        now: clock(),
      });
      await publish(beginStep(journal, { stepId: 'install', now: clock() }));
      await runInstaller(targetVersion, platform);
      await publish(finishStep(journal, { stepId: 'install', now: clock() }));
      await publish(markSucceeded(journal, { now: clock() }));
      dependencies.logger.log(`[update] installed the standalone ${targetVersion} binary at ${STANDALONE_BINARY_PATH}`);
      return { ok: true, reason: null, message: `Installed at ${STANDALONE_BINARY_PATH}.` };
    } catch (error) {
      noteDownloadFailure(error);
      await publish(failRun(journal, { reason: errorText(error), now: clock() }), false);
      return refusal(errorText(error), errorText(error));
    }
  }

  async function findBinaryUpdater(executablePath: string): Promise<string | null> {
    const updaterPath = binaryUpdaterPathBeside(executablePath);
    try {
      await fsPromises.access(updaterPath, fs.constants.X_OK);
      knownBinaryUpdaterPath = updaterPath;
      return updaterPath;
    } catch {
      knownBinaryUpdaterPath = null;
      return null;
    }
  }

  function probeBinaryUpdater(): Promise<string | null> {
    if (!standaloneExecutablePath) return Promise.resolve(null);
    return findBinaryUpdater(standaloneExecutablePath);
  }

  function getBinaryUpdaterPath(): string | null {
    return knownBinaryUpdaterPath;
  }

  async function stageBinaryUpdate(status: UpdateStatus, channel: UpdateChannel, executablePath: string): Promise<UpdateApplyOutcome> {
    const updaterPath = await findBinaryUpdater(executablePath);
    const decision = decidePreflight({
      flavor: status.flavor,
      platform: dependencies.platform || process.platform,
      statusChannel: status.channel,
      configuredChannel: channel,
      updateAvailable: status.updateAvailable,
      isTreeClean: false,
      branch: null,
      upstream: null,
      statusBranch: null,
      statusUpstream: null,
      headSha: null,
      targetSha: null,
      journalState: journal.state,
      restartRequested,
      binaryUpdaterPath: updaterPath,
      targetVersion: status.latest,
      stagedVersion: journal.toVersion,
    });
    if (!decision.ok) return refusal(decision.reason, decision.message);
    if (!updaterPath || !status.latest) return refusal('missing-target-version', 'The target version is unknown. Check for updates again.');
    const targetVersion = status.latest;
    const executableDirectory = path.dirname(executablePath);
    let replaceablePrograms: ReplaceablePrograms | null = null;
    try {
      await publishBegunRun({
        stepIds: ['install'],
        fromSha: status.currentSha,
        toSha: status.latestSha,
        toVersion: targetVersion,
        channel,
        now: clock(),
      });
      await publishRun((current) => beginStep(current, { stepId: 'install', now: clock() }));
      if (isWindows()) replaceablePrograms = await makeProgramsReplaceable(executableDirectory);
      await runInstallCommand(updaterPath, [], executableDirectory, INSTALL_TIMEOUT_MS);
      const versionOutput = await runInstallCommand(executablePath, ['--version'], executableDirectory, VERIFY_TIMEOUT_MS);
      const installedVersion = versionOutput.split(/\r?\n/).map((line) => line.trim()).find((line) => RELEASE_VERSION_LINE.test(line)) ?? '';
      if (!installedVersion || compareReleaseVersions(installedVersion, targetVersion) < 0) {
        throw withFailureKind('binaries-pending', `release-binaries-pending: ${BINARY_UPDATER_NAME} left ${installedVersion || 'an unknown version'} in place because the ${targetVersion} binaries are not published yet; try again in a few minutes`);
      }
      await publishRun((current) => finishStep(current, { stepId: 'install', now: clock() }));
      await publishStaged({ state: 'staged', kind: 'binary', journal: markStaged(journal, { now: clock() }) });
      dependencies.logger.log(`[update] ${BINARY_UPDATER_NAME} installed ${installedVersion} at ${executablePath}`);
      return { ok: true, reason: null, message: 'Update installed. Restart to apply it.' };
    } catch (error) {
      await replaceablePrograms?.restore().catch((restoreError) => {
        dependencies.logger.warn(`[update] could not put back every program in ${executableDirectory}: ${errorText(restoreError)}`);
      });
      noteDownloadFailure(error);
      return endFailedRun(errorText(error));
    }
  }

  async function runInstallCommand(file: string, args: string[], cwd: string, timeout: number): Promise<string> {
    const outcome = await command(file, args, cwd, timeout);
    assertStillDownloading();
    journal = appendStepOutput(journal, 'install', outcome.output);
    if (!outcome.ok) throw new Error(outcome.reason || `${path.basename(file)} failed`);
    return outcome.output;
  }

  async function failHandOff(failureKind: UpdateFailureKind, reason: string, mergeMovedHead: boolean, mergedTo: string | null, sampledHead: string | null): Promise<void> {
    const refusedCleanupSteps: string[] = [];
    if (mergeMovedHead && mergedTo && sampledHead) {
      const restored = await dependencies.gitWorkspace.resetKeepTo({
        projectPath: dependencies.packageRoot,
        expectedHead: mergedTo,
        sha: sampledHead,
        timeoutMs: MERGE_COMMAND_TIMEOUT_MS,
        admissionTimeoutMs: HANDOFF_QUEUE_ADMISSION_TIMEOUT_MS,
      });
      if (restored.admissionRefused) refusedCleanupSteps.push('head reset');
    }
    const removed = await removeStagingFolders({ admissionTimeoutMs: HANDOFF_QUEUE_ADMISSION_TIMEOUT_MS });
    if (removed.admissionRefused) refusedCleanupSteps.push('staging worktree removal');
    const cleanupNote = refusedCleanupSteps.length === 0
      ? ''
      : `; the git queue refused ${refusedCleanupSteps.join(' and ')}`;
    await publish(failRun(journal, { reason: `${reason}${cleanupNote}`, now: clock(), atHandOff: true }), false);
    await recordHandedOff(failureKind);
  }

  async function rebuildStagingAt(descriptor: CloneStagedDescriptor, headSha: string, rebuildDeadline: number): Promise<StagingRebuild> {
    const dependenciesInstalledForSha = descriptor.lockfileChanged ? descriptor.targetSha : descriptor.fromSha;
    const needsInstall = await hasLockfileChanged(dependenciesInstalledForSha, headSha);
    const hasOwnDependencies = descriptor.lockfileChanged || needsInstall;
    const checkout = await gitCommand(['checkout', '--quiet', '--detach', headSha], descriptor.stagingPath);
    if (!checkout.ok) return { failure: `handoff-rebuild-failed: ${checkout.reason}`, hasOwnDependencies };
    if (needsInstall) {
      await fsPromises.rm(path.join(descriptor.stagingPath, 'node_modules'), { recursive: true, force: true });
      const install = await lowPriorityStagingCommand(['ci'], descriptor.stagingPath, rebuildDeadline);
      if (!install.ok) return { failure: `handoff-rebuild-failed: ${install.reason}`, hasOwnDependencies };
      return { failure: null, hasOwnDependencies };
    }
    const build = await lowPriorityStagingCommand(['run', 'build'], descriptor.stagingPath, rebuildDeadline);
    if (!build.ok) return { failure: `handoff-rebuild-failed: ${build.reason}`, hasOwnDependencies };
    return { failure: null, hasOwnDependencies };
  }

  async function lowPriorityStagingCommand(npmArguments: string[], cwd: string, deadline: number): Promise<CommandOutcome> {
    const remainingMs = deadline - clock();
    if (remainingMs <= 0) return { ok: false, output: '', reason: 'the restart ran out of time before npm could run' };
    const throttled = lowPriorityCommand({ file: 'npm', args: npmArguments, platform: dependencies.platform || process.platform });
    return command(throttled.file, throttled.args, cwd, remainingMs);
  }

  async function performHandOff(descriptor: CloneStagedDescriptor, rebuildDeadline: number, firstAdmissionTimeoutMs: number): Promise<void> {
    let mergeMovedHead = false;
    let sampledHead: string | null = null;
    try {
      const stagedHead = await gitCommand(['rev-parse', 'HEAD'], descriptor.stagingPath);
      if (!stagedHead.ok || stagedHead.output.trim() !== descriptor.targetSha) {
        await failHandOff('checkout-changed', 'staging-head-mismatch', false, null, null);
        return;
      }
      const tree = await dependencies.gitWorkspace.probeWorktreeDirty({
        projectPath: dependencies.packageRoot,
        cwd: dependencies.packageRoot,
        admissionTimeoutMs: firstAdmissionTimeoutMs,
      });
      if (tree.admissionRefused) {
        await failHandOff('git-busy', 'handoff-queue-admission-timed-out', false, null, null);
        return;
      }
      if (!tree.ok || tree.dirty || !tree.headSha) {
        await failHandOff('checkout-changed', 'handoff-preflight-failed', false, null, tree.headSha);
        return;
      }
      const handOffHead = tree.headSha;
      let isCheckoutPastTarget = false;
      if (handOffHead !== descriptor.fromSha) {
        const checkoutProbe = await probeCheckoutAgainstTarget(handOffHead, descriptor.targetSha);
        isCheckoutPastTarget = checkoutProbe.fastForward.ok === false && checkoutProbe.fastForward.reason === 'target-already-checked-out';
        const isBorrowedDependencyMismatch = !descriptor.lockfileChanged && checkoutProbe.lockfileChanged;
        if (!isCheckoutPastTarget && (!checkoutProbe.fastForward.ok || isBorrowedDependencyMismatch)) {
          await failHandOff('checkout-changed', 'handoff-preflight-failed', false, null, handOffHead);
          return;
        }
      }
      let stagingOwnsDependencies = descriptor.lockfileChanged;
      if (isCheckoutPastTarget) {
        const rebuild = await rebuildStagingAt(descriptor, handOffHead, rebuildDeadline);
        if (rebuild.failure) {
          await failHandOff('build', rebuild.failure, false, null, handOffHead);
          return;
        }
        stagingOwnsDependencies = rebuild.hasOwnDependencies;
      }
      if (!isCheckoutPastTarget) {
        const merged = await dependencies.gitWorkspace.mergeFastForwardTo({
          projectPath: dependencies.packageRoot,
          expectedHead: handOffHead,
          sha: descriptor.targetSha,
          admissionTimeoutMs: HANDOFF_QUEUE_ADMISSION_TIMEOUT_MS,
          timeoutMs: MERGE_COMMAND_TIMEOUT_MS,
        });
        if (!merged.ok) {
          await failHandOff(FAILURE_KIND_BY_MERGE_OUTCOME[merged.outcome] ?? 'other', merged.err || merged.out || merged.outcome, false, null, merged.sampledHead);
          return;
        }
        mergeMovedHead = merged.sampledHead !== descriptor.targetSha;
        sampledHead = merged.sampledHead;
      }
      const plan = planHandOffRenames({
        root: dependencies.packageRoot,
        stagingPath: descriptor.stagingPath,
        lockfileChanged: stagingOwnsDependencies,
      });
      for (let renameIndex = 0; renameIndex < plan.renames.length; renameIndex += 1) {
        const rename = plan.renames[renameIndex];
        try {
          await fsPromises.rename(rename.from, rename.to);
        } catch (error) {
          const failedReversals = await reverseRenamesWith(fsPromises, plan.reversalsByFailureIndex[renameIndex] || []);
          const markerNote = await noteRestoreMarkerAt(fsPromises, updatePath, failedReversals);
          await failHandOff('files', `handoff-rename-failed: ${errorText(error)}${markerNote}`, mergeMovedHead, descriptor.targetSha, sampledHead);
          return;
        }
      }
      await dependencies.gitWorkspace.removeWorktreeByPath({
        projectPath: dependencies.packageRoot,
        cause: 'update-apply',
        cwd: descriptor.stagingPath,
        admissionTimeoutMs: HANDOFF_QUEUE_ADMISSION_TIMEOUT_MS,
      });
      await publish(markSucceeded(journal, { now: clock() }), false);
      await recordHandedOff();
      stagedDescriptor = null;
    } catch (error) {
      await failHandOff(updateFailureKind(error, null), errorText(error), mergeMovedHead, descriptor.targetSha, sampledHead);
    }
  }

  async function handOffStagedUpdate(): Promise<void> {
    const rebuildDeadline = clock() + HANDOFF_REBUILD_BUDGET_MS;
    await bootRun;
    const descriptor = stagedDescriptor;
    if (descriptor?.kind === 'binary') {
      takeOverFromRun(descriptor);
      stagedDescriptor = null;
      await publish(markSucceeded(journal, { now: clock() }), false);
      await recordHandedOff();
      return;
    }
    if (standaloneExecutablePath || npmGlobalLayout) return;
    if (!descriptor) {
      await removeStagingFolders({ admissionTimeoutMs: HANDOFF_QUEUE_ADMISSION_TIMEOUT_MS });
      return;
    }
    const interruptedGitMs = runPhase === 'downloading' ? FETCH_TIMEOUT_MS : 0;
    takeOverFromRun(descriptor);
    const run = performHandOff(descriptor, rebuildDeadline, HANDOFF_QUEUE_ADMISSION_TIMEOUT_MS + interruptedGitMs).finally(() => { runPhase = 'idle'; });
    activeRun = run;
    await run;
  }

  function takeOverFromRun(descriptor: StagedDescriptor): void {
    runPhase = 'handing-off';
    journal = descriptor.journal;
  }

  function isRestartRequested(): boolean {
    return restartRequested;
  }

  function noteRestartRequested(): void {
    restartRequested = true;
  }

  async function readPersistedJournal(): Promise<PersistedJournalRead> {
    try {
      const parsedJson: unknown = JSON.parse(await fsPromises.readFile(dependencies.journalPath, 'utf8'));
      if (isRecord(parsedJson) && RETIRED_UPDATE_CHANNELS.has(String(parsedJson.channel))) {
        parsedJson.channel = 'release';
        await writeJsonAtomic(dependencies.journalPath, parsedJson, { fsPromises });
      }
      const parsed = UpdateJournalSchema.safeParse(parsedJson);
      if (parsed.success) return { journal: parsed.data, wasPersisted: true };
      return { journal: interruptedDisplayJournal(dependencies.getUpdateChannel(), 'update journal is invalid'), wasPersisted: false };
    } catch (error) {
      if (isMissingFileError(error, { includeNotDir: false })) return { journal: idleJournal(dependencies.getUpdateChannel()), wasPersisted: false };
      return { journal: interruptedDisplayJournal(dependencies.getUpdateChannel(), 'update journal could not be read'), wasPersisted: false };
    }
  }

  async function isStagingCheckoutPresent(): Promise<boolean> {
    return await isFolderPresent(fsPromises, stagingPath) || await isFolderPresent(fsPromises, newerStagingPath);
  }

  async function cleanAfterListening(): Promise<void> {
    const persistedJournal = await readPersistedJournal();
    journal = persistedJournal.journal;
    const journalToDisplay = retireAtBoot(journal, { wasPersisted: persistedJournal.wasPersisted });
    if (journalToDisplay !== journal) await publish(journalToDisplay, false);
    const wasRunInFlight = journal.state === 'staged' || journal.state === 'running';
    if (journal.state === 'staged') {
      await publish(markDiscarded(journal, { reason: 'restarted without handoff', now: clock() }), false);
    }
    if (journal.state === 'running') {
      await publish(markInterrupted(journal, { reason: 'interrupted', now: clock() }), false);
    }
    if (standaloneExecutablePath) {
      if (isWindows()) await removeReplacedPrograms(path.dirname(standaloneExecutablePath));
      return;
    }
    if (npmGlobalLayout) {
      await fsPromises.rm(npmGlobalLayout.stagePrefix, { recursive: true, force: true });
      await fsPromises.rm(npmGlobalLayout.previousPackagePath, { recursive: true, force: true });
      await fsPromises.rm(npmGlobalLayout.quarantinedPackagePath, { recursive: true, force: true });
      return;
    }
    if (wasRunInFlight || await isStagingCheckoutPresent()) await removeStagingFolders();
    await fsPromises.rm(path.join(updatePath, QUARANTINED_DIST_NAME), { recursive: true, force: true });
    await fsPromises.rm(path.join(updatePath, QUARANTINED_DEPENDENCIES_NAME), { recursive: true, force: true });
    if (await hasRestoreMarkerFile(fsPromises, updatePath)) return;
    await fsPromises.rm(path.join(updatePath, PREVIOUS_DIST_BACKUP_NAME), { recursive: true, force: true });
    await fsPromises.rm(path.join(updatePath, PREVIOUS_DEPENDENCIES_BACKUP_NAME), { recursive: true, force: true });
  }

  function startAfterListening(httpServer: ListeningServer): void {
    const start = () => {
      pendingListeningServer = null;
      pendingListeningStart = null;
      bootRun = cleanAfterListening().catch((error) => {
        dependencies.logger.warn(`[update] boot cleanup failed: ${errorText(error)}`);
      });
    };
    if (httpServer.listening) {
      start();
      return;
    }
    pendingListeningServer = httpServer;
    pendingListeningStart = start;
    httpServer.once('listening', start);
  }

  async function whenIdle(): Promise<void> {
    await bootRun;
    await activeRun;
    await journalWriter.idle();
  }

  function stop(): Promise<void> {
    if (pendingListeningServer && pendingListeningStart) {
      pendingListeningServer.removeListener('listening', pendingListeningStart);
      pendingListeningServer = null;
      pendingListeningStart = null;
    }
    return whenIdle();
  }

  return {
    applyUpdate, installStagedBinaries, standaloneExecutablePath: () => standaloneExecutablePath,
    isStandaloneBinaryInstall: () => standaloneExecutablePath !== null && decideInstallFlavor({ standaloneExecutablePath }).flavor === 'binary',
    getJournal, isSupervised, getBinaryUpdaterPath, probeBinaryUpdater,
    handOffStagedUpdate, isRestartRequested, noteRestartRequested, startAfterListening, stop, whenIdle,
  };
}

export { createUpdateApplyLane };
export type { StagedBinariesInstallInput, UpdateApplyOutcome };
