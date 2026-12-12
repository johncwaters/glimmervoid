import type {
  UpdateInstallReport,
  UpdateChannel,
  UpdateJournal,
  UpdateJournalStep,
  UpdateRunState,
  UpdateStepId,
} from '../../shared/contracts/update-journal.ts';
import { parseRemoteFromUpstream } from './branch-sync-core.ts';
import { BINARY_UPDATER_NAME, HOMEBREW_COMMAND, isBinarySwitchFlavor, normalizeSha } from './update-core.ts';
import { STANDALONE_BINARY_PATH } from '../../shared/contracts/control-messages.ts';
import { compareReleaseVersions } from '../../shared/build-channel.ts';

const OUTPUT_TAIL_LINE_CAP = 200;
const PREVIOUS_DIST_BACKUP_NAME = 'prev-dist';
const PREVIOUS_DEPENDENCIES_BACKUP_NAME = 'prev-node_modules';
const QUARANTINED_DIST_NAME = 'broken-dist';
const QUARANTINED_DEPENDENCIES_NAME = 'broken-node_modules';
const SUPPORTED_UPDATE_REMOTE = 'origin';
const LOWEST_SCHEDULING_PRIORITY = '19';
const NPM_PACKAGE_FOLDER_NAME = 'glimmervoid';
const NPM_GLOBAL_UPDATE_FOLDER_NAME = '.glimmervoid-update';
const DASHBOARD_UPDATABLE_FLAVORS = new Set(['clone', 'binary']);

type UpdateArtifact = 'dist' | 'node_modules';

type PreflightRefusalReason =
  | 'unsupported-flavor'
  | 'unsupported-platform'
  | 'supervised-install'
  | 'channel-mismatch'
  | 'no-update-available'
  | 'dirty-tree'
  | 'no-branch'
  | 'no-upstream'
  | 'unsupported-remote'
  | 'checkout-changed'
  | 'missing-target-sha'
  | 'nothing-to-do'
  | 'target-already-checked-out'
  | 'not-fast-forward'
  | 'already-running'
  | 'already-staged'
  | 'restart-requested';

interface PreflightFacts {
  flavor: string;
  platform: string;
  statusChannel: UpdateChannel;
  configuredChannel: UpdateChannel;
  updateAvailable: boolean;
  isTreeClean: boolean;
  branch: string | null;
  upstream: string | null;
  statusBranch: string | null;
  statusUpstream: string | null;
  headSha: string | null;
  targetSha: string | null;
  journalState: UpdateRunState;
  restartRequested: boolean;
  isSupervised?: boolean;
  binaryUpdaterPath?: string | null;
  targetVersion?: string | null;
  stagedVersion?: string | null;
}

type PreflightDecision =
  | { ok: true; lockfileCheckNeeded: true }
  | { ok: false; reason: PreflightRefusalReason; message: string };

interface RenameOperation {
  from: string;
  to: string;
  artifact: UpdateArtifact;
}

interface HandOffRenamePlan {
  renames: RenameOperation[];
  reversalsByFailureIndex: RenameOperation[][];
}

type UpdateTransitionName =
  | 'begin-run'
  | 'begin-step'
  | 'finish-step'
  | 'fail-run'
  | 'mark-staged'
  | 'mark-succeeded'
  | 'mark-discarded'
  | 'mark-interrupted';

const TRANSITIONS_ALLOWED_BY_STATE: Readonly<Record<UpdateRunState, readonly UpdateTransitionName[]>> = Object.freeze({
  idle: Object.freeze<UpdateTransitionName[]>(['begin-run']),
  running: Object.freeze<UpdateTransitionName[]>(['begin-step', 'finish-step', 'fail-run', 'mark-staged', 'mark-succeeded', 'mark-interrupted']),
  staged: Object.freeze<UpdateTransitionName[]>(['begin-run', 'fail-run', 'mark-succeeded', 'mark-discarded']),
  succeeded: Object.freeze<UpdateTransitionName[]>(['begin-run', 'fail-run']),
  failed: Object.freeze<UpdateTransitionName[]>(['begin-run']),
  discarded: Object.freeze<UpdateTransitionName[]>(['begin-run']),
  interrupted: Object.freeze<UpdateTransitionName[]>(['begin-run']),
});

interface RunStartFacts {
  stepIds: readonly UpdateStepId[];
  fromSha: string | null;
  toSha: string | null;
  toVersion: string | null;
  channel: UpdateChannel;
  now: number;
}

interface StepMoment {
  stepId: UpdateStepId;
  now: number;
}

interface EndingMoment {
  reason: string;
  now: number;
}

interface RunFailureMoment extends EndingMoment {
  atHandOff?: boolean;
}

function idleJournal(channel: UpdateChannel): UpdateJournal {
  return {
    state: 'idle',
    fromSha: null,
    toSha: null,
    toVersion: null,
    channel,
    steps: [],
    activeStep: null,
    reason: null,
    startedAt: null,
    finishedAt: null,
  };
}

function interruptedDisplayJournal(channel: UpdateChannel, reason: string): UpdateJournal {
  return { ...idleJournal(channel), state: 'interrupted', reason };
}

function isHandOffFailure(journal: UpdateJournal): boolean {
  return journal.state === 'failed' && journal.failedAtHandOff === true;
}

function retireAtBoot(journal: UpdateJournal, { wasPersisted }: { wasPersisted: boolean }): UpdateJournal {
  if (!wasPersisted) return journal;
  if (isHandOffFailure(journal)) return journal;
  if (journal.state === 'failed' || journal.state === 'interrupted' || journal.state === 'discarded') {
    return idleJournal(journal.channel);
  }
  return journal;
}

function decidePreflight(facts: PreflightFacts): PreflightDecision {
  if (isBinarySwitchFlavor(facts.flavor)) return decideBinarySwitchPreflight(facts);
  if (facts.flavor === 'homebrew') {
    return { ok: false, reason: 'unsupported-flavor', message: `Glimmervoid was installed with Homebrew. Run ${HOMEBREW_COMMAND}, then restart Glimmervoid.` };
  }
  if (!DASHBOARD_UPDATABLE_FLAVORS.has(facts.flavor)) {
    return { ok: false, reason: 'unsupported-flavor', message: 'Use the install command because dashboard updates need a clone, an npm global install or a standalone binary.' };
  }
  if (facts.platform === 'win32' && facts.flavor !== 'binary') {
    return { ok: false, reason: 'unsupported-platform', message: 'Use the install command because dashboard updates are unavailable on Windows.' };
  }
  if (facts.statusChannel !== facts.configuredChannel) {
    return { ok: false, reason: 'channel-mismatch', message: 'The update status is for another channel. Check for updates again.' };
  }
  if (!facts.updateAvailable) {
    return { ok: false, reason: 'no-update-available', message: 'No update is available.' };
  }
  if (facts.flavor === 'binary') return decideBinaryPreflight(facts);
  return decideClonePreflight(facts);
}

function decideBinaryPreflight(facts: PreflightFacts): PreflightDecision {
  if (!facts.binaryUpdaterPath) {
    return { ok: false, reason: 'unsupported-flavor', message: `Use the install command because no ${BINARY_UPDATER_NAME} sits beside this binary.` };
  }
  return decideRunPreflight(facts);
}

function decideRunPreflight(facts: PreflightFacts): PreflightDecision {
  if (facts.journalState === 'running') {
    return { ok: false, reason: 'already-running', message: 'Wait for the current update to finish.' };
  }
  if (isTargetAlreadyStaged(facts)) {
    return { ok: false, reason: 'already-staged', message: 'Restart to apply the staged update.' };
  }
  if (facts.restartRequested) {
    return { ok: false, reason: 'restart-requested', message: 'Wait for the requested restart to finish.' };
  }
  return { ok: true, lockfileCheckNeeded: true };
}

function isTargetAlreadyStaged({ journalState, stagedVersion, targetVersion }: {
  journalState: UpdateRunState;
  stagedVersion?: string | null;
  targetVersion?: string | null;
}): boolean {
  return journalState === 'staged' && compareReleaseVersions(targetVersion, stagedVersion) <= 0;
}

function decideBinarySwitchPreflight(facts: PreflightFacts): PreflightDecision {
  if (facts.isSupervised) {
    return {
      ok: false,
      reason: 'supervised-install',
      message: `Glimmervoid runs as a systemd or launchd service, so Update cannot switch it. Run the install command, point the service's ExecStart (systemd) or ProgramArguments (launchd) at ${STANDALONE_BINARY_PATH}, restart the service, then run npm uninstall -g glimmervoid.`,
    };
  }
  if (facts.statusChannel !== facts.configuredChannel) {
    return { ok: false, reason: 'channel-mismatch', message: 'The update status is for another channel. Check for updates again.' };
  }
  if (!facts.updateAvailable) {
    return { ok: false, reason: 'no-update-available', message: 'No release is available to install. Check for updates again.' };
  }
  return decideRunPreflight(facts);
}

function decideClonePreflight(facts: PreflightFacts): PreflightDecision {
  if (!facts.isTreeClean) {
    return { ok: false, reason: 'dirty-tree', message: 'Commit or discard the checkout changes before updating. Check for updates again.' };
  }
  if (!facts.branch) {
    return { ok: false, reason: 'no-branch', message: 'Check out a branch before updating. Check for updates again.' };
  }
  if (!facts.upstream) {
    return { ok: false, reason: 'no-upstream', message: 'Set an upstream for the checked-out branch before updating. Check for updates again.' };
  }
  if (parseRemoteFromUpstream(facts.upstream) !== SUPPORTED_UPDATE_REMOTE) {
    return { ok: false, reason: 'unsupported-remote', message: 'Track the branch on origin before updating. Check for updates again.' };
  }
  if (facts.statusBranch !== facts.branch || facts.statusUpstream !== facts.upstream) {
    return { ok: false, reason: 'checkout-changed', message: 'The checkout moved since the last check. Check for updates again.' };
  }
  const targetSha = normalizeSha(facts.targetSha);
  if (!targetSha) {
    return { ok: false, reason: 'missing-target-sha', message: 'The target sha is unknown. Check for updates again.' };
  }
  if (normalizeSha(facts.headSha) === targetSha) {
    return { ok: false, reason: 'nothing-to-do', message: 'The checkout is already at the target. Check for updates again.' };
  }
  return decideRunPreflight(facts);
}

function decideFastForward({ canFastForward, isTargetAncestorOfHead }: {
  canFastForward: boolean;
  isTargetAncestorOfHead: boolean;
}): PreflightDecision {
  if (canFastForward) return { ok: true, lockfileCheckNeeded: true };
  if (isTargetAncestorOfHead) {
    return {
      ok: false,
      reason: 'target-already-checked-out',
      message: 'The checkout already contains the update target. Restart to run it.',
    };
  }
  return { ok: false, reason: 'not-fast-forward', message: 'Update the branch manually because the target is not a fast-forward. Check for updates again.' };
}

function planSteps({ lockfileChanged }: { lockfileChanged: boolean }): UpdateStepId[] {
  if (lockfileChanged) return ['fetch', 'stage', 'install', 'build'];
  return ['fetch', 'stage', 'link-deps', 'build'];
}

function lowPriorityCommand({ file, args, platform }: {
  file: string;
  args: string[];
  platform: string;
}): { file: string; args: string[] } {
  if (platform === 'win32') return { file, args };
  return { file: 'nice', args: ['-n', LOWEST_SCHEDULING_PRIORITY, file, ...args] };
}

function planHandOffRenames({
  root,
  stagingPath,
  lockfileChanged,
}: {
  root: string;
  stagingPath: string;
  lockfileChanged: boolean;
}): HandOffRenamePlan {
  const updatePath = `${root}/.glimmervoid/update`;
  const renames: RenameOperation[] = [
    { from: `${root}/dist`, to: `${updatePath}/${PREVIOUS_DIST_BACKUP_NAME}`, artifact: 'dist' },
    { from: `${stagingPath}/dist`, to: `${root}/dist`, artifact: 'dist' },
  ];
  if (lockfileChanged) {
    renames.push(
      { from: `${root}/node_modules`, to: `${updatePath}/${PREVIOUS_DEPENDENCIES_BACKUP_NAME}`, artifact: 'node_modules' },
      { from: `${stagingPath}/node_modules`, to: `${root}/node_modules`, artifact: 'node_modules' },
    );
  }
  return { renames, reversalsByFailureIndex: reversalsFor(renames) };
}

interface NpmGlobalLayout {
  stagePrefix: string;
  previousPackagePath: string;
  quarantinedPackagePath: string;
}

function decideNpmGlobalLayout(packageRoot: string): NpmGlobalLayout | null {
  const segments = packageRoot.replace(/\/+$/, '').split('/');
  const [libName, nodeModulesName, packageName] = segments.slice(-3);
  if (packageName !== NPM_PACKAGE_FOLDER_NAME || nodeModulesName !== 'node_modules' || libName !== 'lib') return null;
  const updatePath = `${segments.slice(0, -1).join('/')}/${NPM_GLOBAL_UPDATE_FOLDER_NAME}`;
  return {
    stagePrefix: `${updatePath}/stage`,
    previousPackagePath: `${updatePath}/previous`,
    quarantinedPackagePath: `${updatePath}/broken`,
  };
}

function reversalsFor(renames: RenameOperation[]): RenameOperation[][] {
  return renames.map((_, failureIndex) => renames
    .slice(0, failureIndex)
    .reverse()
    .map(({ from, to, artifact }) => ({ from: to, to: from, artifact })));
}

function appendTail(existingTail: readonly string[], output: string): string[] {
  const appendedLines = output.split(/\r?\n/);
  if (appendedLines.at(-1) === '') appendedLines.pop();
  return [...existingTail, ...appendedLines].slice(-OUTPUT_TAIL_LINE_CAP);
}

function isTransitionAllowed(state: UpdateRunState, transition: UpdateTransitionName): boolean {
  return TRANSITIONS_ALLOWED_BY_STATE[state].includes(transition);
}

function applyTransition(
  journal: UpdateJournal,
  transition: UpdateTransitionName,
  advance: (allowed: UpdateJournal) => UpdateJournal,
): UpdateJournal {
  if (!isTransitionAllowed(journal.state, transition)) return journal;
  return advance(journal);
}

function replaceStep(
  journal: UpdateJournal,
  stepId: UpdateStepId,
  replace: (step: UpdateJournalStep) => UpdateJournalStep,
): UpdateJournalStep[] {
  return journal.steps.map((step) => step.id === stepId ? replace(step) : step);
}

function isPlannedStep(journal: UpdateJournal, stepId: UpdateStepId): boolean {
  return journal.steps.some((step) => step.id === stepId);
}

function failActiveStep(journal: UpdateJournal, now: number): UpdateJournalStep[] {
  const activeStep = journal.activeStep;
  if (!activeStep) return journal.steps;
  return replaceStep(journal, activeStep, (step) => ({ ...step, status: 'failed', finishedAt: step.finishedAt ?? now }));
}

function waitingUpdateOf({ fromSha, toSha, toVersion, steps, startedAt, finishedAt }: UpdateJournal): UpdateJournal['waiting'] {
  return { fromSha, toSha, toVersion, steps, startedAt, finishedAt };
}

function readyVersionOf(journal: UpdateJournal): string | null {
  if (journal.state === 'staged') return journal.toVersion;
  return journal.waiting?.toVersion ?? null;
}

function beginRun(journal: UpdateJournal, { stepIds, fromSha, toSha, toVersion, channel, now }: RunStartFacts): UpdateJournal {
  return applyTransition(journal, 'begin-run', (current) => ({
    state: 'running',
    fromSha,
    toSha,
    toVersion,
    channel,
    steps: stepIds.map((id) => ({ id, status: 'pending', startedAt: null, finishedAt: null, outputTail: [] })),
    activeStep: null,
    reason: null,
    startedAt: now,
    finishedAt: null,
    ...(current.state === 'staged' ? { waiting: waitingUpdateOf(current) } : {}),
  }));
}

function beginStep(journal: UpdateJournal, { stepId, now }: StepMoment): UpdateJournal {
  if (!isPlannedStep(journal, stepId)) return journal;
  return applyTransition(journal, 'begin-step', (running) => ({
    ...running,
    steps: replaceStep(running, stepId, (step) => ({ ...step, status: 'running', startedAt: step.startedAt ?? now })),
    activeStep: stepId,
  }));
}

function finishStep(journal: UpdateJournal, { stepId, now }: StepMoment): UpdateJournal {
  if (!isPlannedStep(journal, stepId)) return journal;
  return applyTransition(journal, 'finish-step', (running) => ({
    ...running,
    steps: replaceStep(running, stepId, (step) => ({ ...step, status: 'succeeded', finishedAt: now })),
    activeStep: running.activeStep === stepId ? null : running.activeStep,
  }));
}

function failRun(journal: UpdateJournal, { reason, now, atHandOff }: RunFailureMoment): UpdateJournal {
  return applyTransition(journal, 'fail-run', (current) => ({
    ...current,
    state: 'failed',
    failedAtHandOff: atHandOff === true,
    steps: failActiveStep(current, now),
    activeStep: null,
    reason,
    finishedAt: now,
  }));
}

function markStaged(journal: UpdateJournal, { now }: { now: number }): UpdateJournal {
  return applyTransition(journal, 'mark-staged', ({ waiting: _replaced, ...current }) => ({
    ...current,
    state: 'staged',
    activeStep: null,
    reason: null,
    finishedAt: now,
  }));
}

function markSucceeded(journal: UpdateJournal, { now }: { now: number }): UpdateJournal {
  return applyTransition(journal, 'mark-succeeded', (current) => ({
    ...current,
    state: 'succeeded',
    activeStep: null,
    reason: null,
    finishedAt: now,
  }));
}

function markDiscarded(journal: UpdateJournal, { reason, now }: EndingMoment): UpdateJournal {
  return applyTransition(journal, 'mark-discarded', (current) => ({
    ...current,
    state: 'discarded',
    activeStep: null,
    reason,
    finishedAt: now,
  }));
}

function markInterrupted(journal: UpdateJournal, { reason, now }: EndingMoment): UpdateJournal {
  return applyTransition(journal, 'mark-interrupted', ({ waiting: _lost, ...current }) => ({
    ...current,
    state: 'interrupted',
    steps: failActiveStep(current, now),
    activeStep: null,
    reason,
    finishedAt: now,
  }));
}

type UpdateFailureKind = UpdateInstallReport['failure_kind'];

const FAILURE_KIND_BY_STEP: Readonly<Record<UpdateStepId, UpdateFailureKind>> = { fetch: 'fetch', stage: 'stage', install: 'install', 'link-deps': 'install', build: 'build' };
const FAILURE_KIND_BY_MERGE_OUTCOME: Readonly<Record<string, UpdateFailureKind>> = { 'head-mismatch': 'checkout-changed', 'head-unreadable': 'checkout-changed', 'merge-failed': 'checkout-changed', 'queue-admission-timed-out': 'git-busy' };
const NETWORK_FAILURE = /ENOTFOUND|ECONNRE|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|could ?n[o']t (?:resolve|connect)|could not (?:resolve|connect)|failed to connect|connection (?:refused|timed out|reset)|network is unreachable/i;
const DISK_FULL_FAILURE = /ENOSPC|no space left/i;

function withFailureKind(kind: UpdateFailureKind, message: string): Error {
  return Object.assign(new Error(message), { failureKind: kind });
}

function updateFailureKind(error: unknown, step: UpdateStepId | null): UpdateFailureKind {
  const failure = error as { failureKind?: UpdateFailureKind; name?: string; code?: string; message?: string; stderr?: unknown; cause?: { code?: string } } | null;
  if (failure?.failureKind) return failure.failureKind;
  const evidence = [failure?.code, failure?.cause?.code, failure?.message, failure?.stderr].filter(Boolean).join('\n');
  if (DISK_FULL_FAILURE.test(evidence)) return 'disk-full';
  if (failure?.name === 'TimeoutError' || NETWORK_FAILURE.test(evidence)) return 'network';
  return step ? FAILURE_KIND_BY_STEP[step] : 'other';
}

export {
  appendTail,
  beginRun,
  beginStep,
  decideFastForward,
  decideNpmGlobalLayout,
  decidePreflight,
  isTargetAlreadyStaged,
  failRun,
  finishStep,
  idleJournal,
  interruptedDisplayJournal,
  lowPriorityCommand,
  markDiscarded,
  markInterrupted,
  markStaged,
  markSucceeded,
  planHandOffRenames,
  planSteps,
  readyVersionOf,
  PREVIOUS_DEPENDENCIES_BACKUP_NAME,
  PREVIOUS_DIST_BACKUP_NAME,
  QUARANTINED_DEPENDENCIES_NAME,
  QUARANTINED_DIST_NAME,
  retireAtBoot,
  FAILURE_KIND_BY_MERGE_OUTCOME,
  updateFailureKind,
  withFailureKind,
};
export type { PreflightDecision, RenameOperation, UpdateFailureKind };
