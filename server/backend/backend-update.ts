import type { UpdateApplyRefusal, UpdateStatus } from '../../shared/contracts/control-messages.ts';
import type { UpdateChannel, UpdateJournal, UpdateJournalSummary } from '../../shared/contracts/update-journal.ts';
import type { ControlBroadcast } from './backend-websockets.ts';
import type { UpdateApplyOutcome } from '../update-apply.ts';
import { decideFastForward, decidePreflight, readyVersionOf } from '../core/update-apply-core.ts';
import { decideUpdateStatus, isBinarySwitchFlavor, normalizeUpdateChannel, shortSha } from '../core/update-core.ts';
import { checkForUpdate as defaultCheckForUpdate } from '../update-check.ts';
import type { UpdateCheckStatus } from '../update-check.ts';
import { clock } from '../../shared/clock.ts';
import { startAwakeStopwatch } from '../awake-timer.ts';
import { isHostWake } from '../core/idle-stop-core.ts';

const UPDATE_RECHECK_MS = 15 * 60 * 1000;
const DOWNLOAD_RETRY_MAX_MS = 24 * 60 * 60 * 1000;

type CheckForUpdate = (options: {
  currentVersion: string;
  updateChannel: UpdateChannel;
  abortController: AbortController;
}) => Promise<UpdateCheckStatus | null>;

interface BackendUpdateDependencies {
  config: { checkForUpdates?: boolean; updateChannel?: UpdateChannel };
  currentVersion: string;
  platform?: NodeJS.Platform;
  checkForUpdate: CheckForUpdate | undefined;
  getUpdateJournal?: () => UpdateJournal | null;
  isRestartRequested?: () => boolean;
  isSupervised?: () => boolean;
  getBinaryUpdaterPath?: () => string | null;
  probeBinaryUpdater?: () => Promise<unknown>;
  broadcastControl: ControlBroadcast;
  logger: Pick<Console, 'log'>;
  now?: () => number;
  downloadUpdate?: () => Promise<UpdateApplyOutcome>;
  managedBy?: string | null;
}

interface BackendUpdateCheck {
  applySettings(): void;
  checkNow(): Promise<UpdateStatus>;
  getStatus(): UpdateStatus | null;
  refreshApplyAvailability(): void;
  start(): void;
  stop(): void;
}

type RecordedUpdateStatus = Omit<UpdateStatus, 'journalSummary' | 'applyRefusal'>;

function journalSummary(journal: UpdateJournal | null | undefined): UpdateJournalSummary | null {
  if (!journal) return null;
  return {
    state: journal.state,
    activeStep: journal.activeStep,
    reason: journal.reason,
    startedAt: journal.startedAt,
    finishedAt: journal.finishedAt,
    readyVersion: readyVersionOf(journal),
  };
}

function createBackendUpdateCheck(dependencies: BackendUpdateDependencies): BackendUpdateCheck {
  const managedBy = dependencies.managedBy ?? null;
  let recordedStatus: RecordedUpdateStatus | null = null;
  let lastLaneSignature: string | null = null;
  let updateAbort: AbortController | null = null;
  let updateRecheckInterval: NodeJS.Timeout | null = null;
  let inFlight: Promise<UpdateStatus> | null = null;
  let lastChannel = normalizeUpdateChannel(dependencies.config.updateChannel);
  let lastSurfacedIdentity: string | null = null;
  let lastSurfacedDeprecation: string | null = null;
  let lastDownloadedIdentity: string | null = null;
  let downloadFailures: { identity: string; count: number; retryAtMs: number } | null = null;
  let pendingChannelRefresh = false;
  let stopped = false;
  const now = dependencies.now || (() => clock.nowMs());
  const platform: string = dependencies.platform || process.platform;

  function decideApplyRefusal(
    recorded: RecordedUpdateStatus,
    journal: UpdateJournal | null | undefined,
  ): UpdateApplyRefusal | null {
    const alreadyCheckedOut = decideFastForward({
      canFastForward: false,
      isTargetAncestorOfHead: recorded.reason === 'release-already-checked-out',
    });
    if (!alreadyCheckedOut.ok && alreadyCheckedOut.reason === 'target-already-checked-out') {
      return { reason: alreadyCheckedOut.reason, message: alreadyCheckedOut.message };
    }
    const decision = decidePreflight({
      flavor: recorded.flavor,
      platform,
      statusChannel: recorded.channel,
      configuredChannel: normalizeUpdateChannel(dependencies.config.updateChannel),
      updateAvailable: recorded.updateAvailable,
      isTreeClean: recorded.isTreeClean === true,
      branch: recorded.installedBranch,
      upstream: recorded.upstream,
      statusBranch: recorded.installedBranch,
      statusUpstream: recorded.upstream,
      headSha: recorded.currentSha,
      targetSha: recorded.latestSha,
      journalState: journal?.state || 'idle',
      restartRequested: dependencies.isRestartRequested?.() === true,
      isSupervised: dependencies.isSupervised?.() === true,
      binaryUpdaterPath: dependencies.getBinaryUpdaterPath?.() ?? null,
      targetVersion: recorded.latest,
      stagedVersion: journal?.toVersion ?? null,
    });
    if (!decision.ok) return { reason: decision.reason, message: decision.message };
    return null;
  }

  function projectStatus(recorded: RecordedUpdateStatus): UpdateStatus {
    const journal = dependencies.getUpdateJournal?.();
    return {
      ...recorded,
      journalSummary: journalSummary(journal),
      applyRefusal: decideApplyRefusal(recorded, journal),
    };
  }

  function laneSignature(status: UpdateStatus): string {
    return `${status.journalSummary?.state || 'none'}|${status.journalSummary?.readyVersion || 'none'}|${status.applyRefusal?.reason || 'none'}`;
  }

  function broadcastStatus(status: UpdateStatus): void {
    lastLaneSignature = laneSignature(status);
    dependencies.broadcastControl({ type: 'update-status', ...status });
  }

  function getStatus(): UpdateStatus | null {
    if (!recordedStatus) return null;
    return projectStatus(recordedStatus);
  }

  function refreshApplyAvailability(): void {
    if (stopped || !recordedStatus) return;
    const status = projectStatus(recordedStatus);
    if (laneSignature(status) === lastLaneSignature) return;
    broadcastStatus(status);
  }

  function uncheckedStatus(channel: UpdateChannel, lastCheckAt: number, reason: string | null): UpdateCheckStatus {
    return {
      ...decideUpdateStatus({
        currentVersion: dependencies.currentVersion,
        channel,
        reason,
      }),
      installedBranch: null,
      upstream: null,
      isTreeClean: null,
      lastCheckAt,
    };
  }

  function failedStatus(channel: UpdateChannel, lastCheckAt: number): UpdateCheckStatus {
    return uncheckedStatus(channel, lastCheckAt, 'update-check-failed');
  }

  function recordStatus(updateResult: UpdateCheckStatus | null, checkedAt: number, channel: UpdateChannel): UpdateStatus {
    recordedStatus = { ...(updateResult || failedStatus(channel, checkedAt)), platform, lastCheckAt: checkedAt, managedBy };
    const status = projectStatus(recordedStatus);
    broadcastStatus(status);
    return status;
  }

  function surfaceAvailableUpdate(status: UpdateStatus): void {
    if (!status.updateAvailable) return;
    const identity = status.latest || status.latestSha;
    if (identity && identity === lastSurfacedIdentity) return;
    lastSurfacedIdentity = identity;
    const currentRelease = status.current || shortSha(status.currentSha) || 'unknown';
    const latestRelease = status.latest || shortSha(status.latestSha) || 'unknown';
    dependencies.logger.log(
      `[update] A newer glimmervoid is available: ${currentRelease} -> ${latestRelease}. Update: ${status.command}`,
    );
  }

  function surfaceDeprecation(status: UpdateStatus): void {
    if (!status.deprecation || status.deprecation === lastSurfacedDeprecation) return;
    lastSurfacedDeprecation = status.deprecation;
    const currentRelease = status.current || shortSha(status.currentSha) || 'unknown';
    dependencies.logger.log(
      `[update] SECURITY: glimmervoid ${currentRelease} is deprecated (${status.deprecation}). Update: ${status.command}`,
    );
  }

  function downloadInBackground(status: UpdateStatus): void {
    const downloadUpdate = dependencies.downloadUpdate;
    if (!downloadUpdate || dependencies.config.checkForUpdates === false) return;
    if (!status.updateAvailable || status.applyRefusal || isBinarySwitchFlavor(status.flavor)) return;
    const identity = status.latestSha || status.latest;
    if (!identity || identity === lastDownloadedIdentity) return;
    const priorFailures = downloadFailures?.identity === identity ? downloadFailures : null;
    if (priorFailures && status.lastCheckAt < priorFailures.retryAtMs) return;
    lastDownloadedIdentity = identity;
    dependencies.logger.log(`[update] downloading ${status.latest || shortSha(status.latestSha)} in the background`);
    const startedAtMs = now();
    const awakeStopwatch = startAwakeStopwatch({ now });
    const allowLaterRetry = (): void => {
      const sleptMs = now() - startedAtMs - awakeStopwatch.awakeElapsedMs();
      awakeStopwatch.stop();
      if (lastDownloadedIdentity === identity) lastDownloadedIdentity = null;
      if (isHostWake(sleptMs)) {
        dependencies.logger.log('[update] this machine slept during the download; it is tried again at the next check');
        return;
      }
      const count = (priorFailures?.count ?? 0) + 1;
      const retryDelayMs = Math.min(UPDATE_RECHECK_MS * 2 ** (count - 1), DOWNLOAD_RETRY_MAX_MS);
      downloadFailures = { identity, count, retryAtMs: status.lastCheckAt + retryDelayMs };
    };
    void downloadUpdate().then(
      (outcome) => {
        if (outcome.ok) {
          awakeStopwatch.stop();
          return;
        }
        allowLaterRetry();
        dependencies.logger.log(`[update] background download stopped: ${outcome.message}`);
      },
      (error: unknown) => {
        allowLaterRetry();
        dependencies.logger.log(`[update] background download failed: ${String(error)}`);
      },
    );
  }

  function runCheck(): Promise<UpdateStatus> {
    if (inFlight) return inFlight;
    const channel = normalizeUpdateChannel(dependencies.config.updateChannel);
    const checkedAt = now();
    if (managedBy) return Promise.resolve(recordStatus(uncheckedStatus(channel, checkedAt, null), checkedAt, channel));
    updateAbort = new AbortController();
    const runUpdateCheck = dependencies.checkForUpdate || defaultCheckForUpdate;
    const updaterProbe = Promise.resolve(dependencies.probeBinaryUpdater?.()).catch(() => null);
    const run = runUpdateCheck({
      currentVersion: dependencies.currentVersion,
      updateChannel: channel,
      abortController: updateAbort,
    })
      .catch(() => null)
      .then(async (updateResult) => {
        await updaterProbe;
        if (stopped || channel !== normalizeUpdateChannel(dependencies.config.updateChannel)) {
          return projectStatus({ ...failedStatus(channel, checkedAt), platform, managedBy });
        }
        const status = recordStatus(updateResult, checkedAt, channel);
        surfaceAvailableUpdate(status);
        surfaceDeprecation(status);
        downloadInBackground(status);
        return status;
      })
      .finally(() => {
        inFlight = null;
        updateAbort = null;
        if (!pendingChannelRefresh) return;
        pendingChannelRefresh = false;
        if (stopped) return;
        void runCheck();
      });
    inFlight = run;
    return run;
  }

  function resetRecordedStateOnChannelChange(): boolean {
    const channel = normalizeUpdateChannel(dependencies.config.updateChannel);
    if (channel === lastChannel) return false;
    lastChannel = channel;
    recordedStatus = null;
    lastLaneSignature = null;
    lastSurfacedIdentity = null;
    lastDownloadedIdentity = null;
    updateAbort?.abort();
    return true;
  }

  function refreshForChangedChannel(): void {
    if (inFlight) {
      pendingChannelRefresh = true;
      return;
    }
    void runCheck();
  }

  function applySettings(): void {
    if (stopped) return;
    const hasChannelChanged = resetRecordedStateOnChannelChange();
    if (managedBy) {
      void runCheck();
      return;
    }
    if (dependencies.config.checkForUpdates === false) {
      pendingChannelRefresh = false;
      cancelAutomaticChecks();
      return;
    }
    if (hasChannelChanged) refreshForChangedChannel();
    start();
  }

  function start(): void {
    if (stopped) return;
    if (managedBy) {
      void runCheck();
      return;
    }
    if (updateRecheckInterval || dependencies.config.checkForUpdates === false) return;
    void runCheck();
    updateRecheckInterval = setInterval(() => {
      if (stopped || dependencies.config.checkForUpdates === false) return;
      void runCheck();
    }, UPDATE_RECHECK_MS);
    updateRecheckInterval.unref();
  }

  function cancelAutomaticChecks(): void {
    if (updateRecheckInterval) clearInterval(updateRecheckInterval);
    updateRecheckInterval = null;
  }

  function stop(): void {
    stopped = true;
    pendingChannelRefresh = false;
    updateAbort?.abort();
    cancelAutomaticChecks();
  }

  return { applySettings, checkNow: runCheck, getStatus, refreshApplyAvailability, start, stop };
}

export { createBackendUpdateCheck };
export type { CheckForUpdate, UpdateStatus };
