import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkflowsState } from '../shared/contracts/workflows.ts';
import type { WorkflowsState as WorkflowsStateType, WorkflowWriteTarget } from '../shared/contracts/workflows.ts';
import { CommitSha, prKey } from '../shared/contracts/github-ids.ts';
import type { Config } from '../shared/contracts/config.ts';
import { bootStaggerDelay } from './boot-stagger.ts';
import { glimmervoidHomeDir } from './config-store.ts';
import * as core from './core/workflows-core.ts';
import { MY_PRS_FIX_CHECKOUT_DIRNAME, MY_PRS_FIX_WORK_BRANCH, keepMergeablePushArgs, pushFailureReason } from './github/core/my-prs-core.ts';
import { drainPending, firstLine } from './lanes/ephemeral-session.ts';
import { createJsonStateStore } from './json-file.ts';
import { createLaneRunner } from './lanes/lane-runner.ts';
import type { SharedClock } from './lanes/lane-runner.ts';
import { EMPTY_TREE_SHA, fetchSessionCommits, signSessionCommits, trustedGuardedCommitGit } from './github/my-prs-wiring.ts';
import type { KeepMergeableSessionOutcome } from './github/my-prs-wiring.ts';
import type { createGuardedPrStaging, GuardedCommitGit } from './github/my-prs-wiring.ts';
import { createPrGh } from './github/pr-gh.ts';
import type { PrGh } from './github/pr-gh.ts';
import type { LaneRepoCache } from './lanes/lane-reaper.ts';
import type { GitWorkspaceInstance } from './git/git-workspace.ts';
import { ancestorProvenProbe, ancestryFromResult, buildTipProbe, proveMergedAcrossTips } from './core/merge-proof-core.ts';
import type { MergeProof } from './core/merge-proof-core.ts';
import { makeLaneWorkDir } from './lanes/lane-spawn.ts';
import type { GithubLaneStore } from './github/github-store-wiring.ts';
import { createWorkflowSessionQueue, createWorkflowsPoller } from './workflows-poller.ts';
import type { SpawnSession, WorkflowPasteTarget, WorkflowsPoller, WorkflowsPollerDependencies } from './workflows-poller.ts';
import { clock as timeClock } from '../shared/clock.ts';

type SpawnAction = Parameters<SpawnSession>[0];
type WriteTarget = WorkflowWriteTarget;

const WRITE_REF_PREFIX = 'refs/glimmervoid-workflow-writes/';
const WORK_BRANCH_REF = `refs/heads/${MY_PRS_FIX_WORK_BRANCH}`;
const NETWORK_GIT_ENV: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };

interface StagedWrite {
  projectPath: string;
  defaultBranch: string;
  branch: string;
  startSha: string;
  leaseSha: string;
}

function remoteRefs(lsRemoteOutput: string, branch: string): { defaultBranch: string | null; rollingTip: string } {
  const lines = lsRemoteOutput.split('\n').map((line) => line.trim()).filter(Boolean);
  const symref = lines.find((line) => line.startsWith('ref: refs/heads/') && line.endsWith('\tHEAD'));
  const defaultBranch = symref ? symref.slice('ref: refs/heads/'.length, -'\tHEAD'.length) : null;
  const rollingLine = lines.find((line) => line.endsWith(`\trefs/heads/${branch}`));
  const rollingTip = CommitSha.safeParse(rollingLine?.split('\t')[0] ?? '');
  return { defaultBranch, rollingTip: rollingTip.success ? rollingTip.data : '' };
}

function createWorkflowsStateIo(statePath: string, log: Pick<Console, 'warn'>) {
  let loaded: WorkflowsStateType | null = null;
  const store = createJsonStateStore<WorkflowsStateType>({
    name: 'workflows state', filePath: statePath,
    parse: (raw) => {
      const parsed = WorkflowsState.safeParse(raw);
      return parsed.success ? parsed.data : null;
    },
    adopt: (state) => { loaded = state; },
    warn: (message, fields) => log.warn(`[${core.WORKFLOWS_LANE_ID}] ${message} ${JSON.stringify(fields)}`),
  });
  return {
    async readState(): Promise<WorkflowsStateType | null> {
      await store.load();
      return loaded;
    },
    async writeState(state: WorkflowsStateType): Promise<void> {
      const parsed = WorkflowsState.parse(state);
      await store.write(parsed, () => `${JSON.stringify(parsed, null, 2)}\n`);
      loaded = parsed;
    },
  };
}

function missingCommitOutcome(earlyExit: string | null): { skipped: string } | { error: string } {
  return earlyExit === null ? { skipped: 'the session committed nothing' } : { error: earlyExit };
}

function warnOfSessionProblem({ outcome, earlyExit }: KeepMergeableSessionOutcome, warn: (message: string) => void): void {
  if (outcome === 'timed-out') warn('the session ran past its deadline');
  if (earlyExit !== null) warn(earlyExit);
}

export function createWorkflowSpawn({
  staging, workRoot, makeWorkDir = makeLaneWorkDir, log = console, repoCache, github, mergeProbe, commitGit = trustedGuardedCommitGit(), notify = () => {},
}: {
  staging: Pick<ReturnType<typeof createGuardedPrStaging>, 'stageCheckout' | 'runSession'>;
  workRoot: string;
  makeWorkDir?: typeof makeLaneWorkDir;
  log?: Pick<Console, 'log' | 'warn'>;
  repoCache: Pick<LaneRepoCache, 'ensureRepo'>;
  github: Pick<PrGh, 'openPr'>;
  mergeProbe: Pick<GitWorkspaceInstance, 'isAncestor' | 'resolveMergeProbeEnv' | 'writeMergedTree' | 'treeOid'>;
  commitGit?: GuardedCommitGit;
  notify?: (notification: { sessionName: string; message: string }) => void;
}) {
  const { runGit } = commitGit;

  async function fetchRunRef(projectPath: string, branch: string, runRef: string, signal: AbortSignal): Promise<{ sha: string } | { error: string }> {
    const fetched = await runGit(['fetch', '--quiet', '--no-tags', '--filter=blob:none', 'origin', `+refs/heads/${branch}:${runRef}`], projectPath, signal, NETWORK_GIT_ENV);
    if (!fetched.ok) return { error: `could not fetch ${branch} ${fetched.err}` };
    const resolved = await runGit(['rev-parse', '--verify', `${runRef}^{commit}`], projectPath, signal);
    const sha = CommitSha.safeParse(resolved.out);
    if (!resolved.ok || !sha.success) return { error: `could not read ${branch} ${resolved.err}` };
    return { sha: sha.data };
  }

  async function isRollingBranchMerged(projectPath: string, defaultSha: string, rollingSha: string): Promise<MergeProof> {
    const ancestry = ancestryFromResult(await mergeProbe.isAncestor({ projectPath, ancestorSha: rollingSha, descendantSha: defaultSha }));
    if (ancestry === true) return proveMergedAcrossTips([ancestorProvenProbe()]);
    const probeEnv = await mergeProbe.resolveMergeProbeEnv({ projectPath });
    const integrationTree = await mergeProbe.treeOid({ projectPath, sha: defaultSha });
    if (!probeEnv.ok) return proveMergedAcrossTips([buildTipProbe({ isAncestor: ancestry, integrationTree, mergeTree: { ok: false, outcome: 'failed' } })]);
    const mergeTree = await mergeProbe.writeMergedTree({ projectPath, integrationSha: defaultSha, branchSha: rollingSha, probeEnv: probeEnv.probeEnv });
    return proveMergedAcrossTips([buildTipProbe({ isAncestor: ancestry, integrationTree, mergeTree })]);
  }

  async function startOfWrite(projectPath: string, branch: string, runRefPrefix: string, signal: AbortSignal): Promise<{ defaultBranch: string; startSha: string; leaseSha: string } | { error: string }> {
    const listed = await runGit(['ls-remote', '--symref', 'origin', 'HEAD', `refs/heads/${branch}`], projectPath, signal, NETWORK_GIT_ENV);
    if (!listed.ok) return { error: `could not list the branches ${listed.err}` };
    const { defaultBranch, rollingTip } = remoteRefs(listed.out, branch);
    if (!defaultBranch) return { error: 'could not read the default branch' };
    const defaultTip = await fetchRunRef(projectPath, defaultBranch, `${runRefPrefix}default`, signal);
    if ('error' in defaultTip) return defaultTip;
    if (!rollingTip) return { defaultBranch, startSha: defaultTip.sha, leaseSha: '' };
    const rollingFetched = await fetchRunRef(projectPath, branch, `${runRefPrefix}rolling`, signal);
    if ('error' in rollingFetched) return rollingFetched;
    if (rollingFetched.sha !== rollingTip) return { error: `${branch} moved while it was fetched` };
    const merged = await isRollingBranchMerged(projectPath, defaultTip.sha, rollingTip);
    if (merged.verdict === 'undecidable') return { error: `could not tell whether ${branch} is already merged (${merged.reason})` };
    const startSha = merged.verdict === 'merged' ? defaultTip.sha : rollingTip;
    return { defaultBranch, startSha, leaseSha: rollingTip };
  }

  async function stageWriteTarget(projectPath: string, branch: string, workDir: string, runRefPrefix: string, signal: AbortSignal): Promise<StagedWrite | { error: string }> {
    const start = await startOfWrite(projectPath, branch, runRefPrefix, signal);
    if ('error' in start) return start;
    const hydrated = await runGit(['diff', '--shortstat', EMPTY_TREE_SHA, start.startSha], projectPath, signal, NETWORK_GIT_ENV);
    if (!hydrated.ok) return { error: `could not fetch the file contents ${hydrated.err}` };
    const checkoutPath = path.join(workDir, core.WORKFLOW_WRITE_CHECKOUT_DIRNAME);
    const checkoutSteps: [string[], string][] = [
      [['clone', '--quiet', '--shared', '--no-checkout', projectPath, checkoutPath], workDir],
      [['checkout', '--quiet', '-B', MY_PRS_FIX_WORK_BRANCH, start.startSha], checkoutPath],
    ];
    for (const [args, cwd] of checkoutSteps) {
      const staged = await runGit(args, cwd, signal);
      if (!staged.ok) return { error: `could not stage the checkout ${staged.err}` };
    }
    return { projectPath, branch, ...start };
  }

  async function changedPathsPerCommit(projectPath: string, startSha: string, resultSha: string, signal: AbortSignal): Promise<string[] | null> {
    const listed = await runGit(['log', '--no-renames', '--name-only', '--format=', '-z', `${startSha}..${resultSha}`], projectPath, signal);
    if (!listed.ok) return null;
    return [...new Set(listed.out.split('\0').map((changedPath) => changedPath.trim()).filter(Boolean))];
  }

  async function handOffWrite(writes: WriteTarget, staged: StagedWrite & Pick<KeepMergeableSessionOutcome, 'earlyExit'>, checkoutPath: string, runRefPrefix: string, signal: AbortSignal): Promise<{ pushedSha: string } | { skipped: string } | { error: string }> {
    const sessionHead = await runGit(['rev-parse', '--verify', `${WORK_BRANCH_REF}^{commit}`], checkoutPath, signal);
    if (!sessionHead.ok) return { error: `not pushed: could not read the session commit ${sessionHead.err}` };
    if (sessionHead.out === staged.startSha) return missingCommitOutcome(staged.earlyExit);
    const handoffRef = `${runRefPrefix}handoff`;
    const fetched = await fetchSessionCommits(commitGit, { projectPath: staged.projectPath, baseSha: staged.startSha }, checkoutPath, staged.startSha, handoffRef, signal);
    if (!fetched.ok) return { error: `not pushed: could not read the session commit ${fetched.err}` };
    const handoffTip = await runGit(['rev-parse', '--verify', `${handoffRef}^{commit}`], staged.projectPath, signal);
    const resultSha = CommitSha.safeParse(handoffTip.out);
    if (!handoffTip.ok || !resultSha.success) return { error: `not pushed: could not read the session commit ${handoffTip.err}` };
    const parents = await runGit(['rev-list', '--parents', resultSha.data, '--not', staged.startSha], staged.projectPath, signal);
    if (!parents.ok) return { error: `not pushed: could not list the session commits ${parents.err}` };
    const changed = await changedPathsPerCommit(staged.projectPath, staged.startSha, resultSha.data, signal);
    if (!changed) return { error: 'not pushed: could not list the changed files' };
    const decision = core.workflowWriteHandoff({ startSha: staged.startSha, resultSha: resultSha.data, parentsBySha: core.parseRevListParents(parents.out), changedPaths: changed, allowedFolders: writes.paths });
    if (!decision.push) return { error: `not pushed: ${decision.reason}` };
    const signed = await signSessionCommits(commitGit, staged.projectPath, { headSha: staged.startSha, baseSha: staged.startSha, resultSha: resultSha.data }, signal);
    if (!signed.ok) return { error: `not pushed: could not sign the session commits ${signed.err}` };
    if (signal.aborted) return { error: 'not pushed: stopped' };
    const pushed = await runGit(keepMergeablePushArgs(`https://github.com/${writes.repo}.git`, staged.branch, staged.leaseSha, signed.sha), staged.projectPath, signal, NETWORK_GIT_ENV);
    if (!pushed.ok) return { error: `pushing to ${staged.branch} of ${writes.repo} failed: ${pushFailureReason(pushed.stderr ?? '', pushed.err)}` };
    return { pushedSha: signed.sha };
  }

  async function deleteRunRefs(projectPath: string, runRefPrefix: string): Promise<void> {
    const listed = await runGit(['for-each-ref', '--format=%(refname)', runRefPrefix], projectPath);
    const runRefs = listed.ok ? listed.out.split('\n').map((line) => line.trim()).filter((refName) => refName.startsWith(runRefPrefix)) : [];
    for (const refName of runRefs) await runGit(['update-ref', '-d', refName], projectPath);
  }

  return async ({ rule, action, event }: SpawnAction, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return;
    const pr = { key: prKey(event.pr.repo, event.pr.number), repo: event.pr.repo, number: event.pr.number, baseRefName: event.pr.baseRefName, headRefOid: event.pr.headRefOid };
    const sessionName = core.workflowSessionName({ rule, event });
    const warn = (message: string) => log.warn(`[${core.WORKFLOWS_LANE_ID}] ${rule.id} session for ${pr.key}: ${firstLine(message)}`);
    const reportWriteFailure = (message: string) => {
      warn(message);
      notify({ sessionName, message: `${rule.name}: the update from ${pr.key} was not pushed: ${firstLine(message)}` });
    };
    const workDir = await makeWorkDir(workRoot, pr.key);
    const runRefPrefix = `${WRITE_REF_PREFIX}${randomUUID()}/`;
    let pendingSession: Promise<unknown> | null = null;
    let writeProjectPath: string | null = null;
    try {
      const staged = await staging.stageCheckout(pr, workDir.dir, signal);
      if (signal.aborted) return;
      if ('error' in staged) return warn(`not started: ${staged.error}`);
      const writes = action.writes ?? null;
      const branch = core.workflowWriteBranch(rule.id);
      writeProjectPath = writes ? await repoCache.ensureRepo(writes.repo) : null;
      if (writes && !writeProjectPath) return reportWriteFailure(`not started: could not clone ${writes.repo}`);
      const stagedWrite = writes && writeProjectPath ? await stageWriteTarget(writeProjectPath, branch, workDir.dir, runRefPrefix, signal) : null;
      if (signal.aborted) return;
      if (stagedWrite && 'error' in stagedWrite) return reportWriteFailure(`not started: ${writes?.repo}: ${stagedWrite.error}`);
      const writeTarget = writes ? { directory: core.WORKFLOW_WRITE_CHECKOUT_DIRNAME, branch: MY_PRS_FIX_WORK_BRANCH, writes } : null;
      await fs.writeFile(path.join(workDir.dir, core.WORKFLOW_PROMPT_FILENAME), core.workflowSpawnPrompt(action.promptTemplate, event, MY_PRS_FIX_CHECKOUT_DIRNAME, writeTarget), 'utf8');
      const session = await staging.runSession({
        idPrefix: core.WORKFLOWS_LANE_ID, name: sessionName, workDir: workDir.dir, signal,
        onPending: (pending) => { pendingSession = pending; }, initialPrompt: core.WORKFLOW_BOOTSTRAP_PROMPT,
      });
      await drainPending(pendingSession);
      warnOfSessionProblem(session, warn);
      if (!writes || !stagedWrite || signal.aborted || session.outcome !== 'finished') return;
      const handedOff = await handOffWrite(writes, { ...stagedWrite, earlyExit: session.earlyExit }, path.join(workDir.dir, core.WORKFLOW_WRITE_CHECKOUT_DIRNAME), runRefPrefix, signal);
      if ('skipped' in handedOff) return log.log(`[${core.WORKFLOWS_LANE_ID}] ${rule.id} session for ${pr.key} pushed nothing: ${handedOff.skipped}`);
      if ('error' in handedOff) return reportWriteFailure(handedOff.error);
      log.log(`[${core.WORKFLOWS_LANE_ID}] ${rule.id} pushed ${handedOff.pushedSha} to ${branch} of ${writes.repo} for ${pr.key}`);
      const opened = await github.openPr({ repo: writes.repo, head: branch, base: stagedWrite.defaultBranch, ...core.workflowWritePr(rule, event) });
      if (!opened.ok) reportWriteFailure(`pushed ${branch} but could not open its pull request: ${opened.err}`);
    } finally {
      await drainPending(pendingSession);
      if (writeProjectPath) await deleteRunRefs(writeProjectPath, runRefPrefix);
      await workDir.cleanup();
    }
  };
}

interface WorkflowsWiringOptions {
  config: Pick<Config, 'github'> & { workflows?: unknown };
  notificationManager: { trigger(sessionName: string, category: string, message: string): unknown };
  spawnSession: SpawnSession;
  linkedSession?: (pullRequestKey: string) => WorkflowPasteTarget | null;
  log?: Pick<Console, 'warn'>;
  homeDir?: string;
  github?: WorkflowsPollerDependencies['github'];
  store: WorkflowsPollerDependencies['store'] & Pick<GithubLaneStore, 'subscribe'>;
  clock?: SharedClock;
  sweepLeftovers?: () => Promise<void>;
  createPoller?: (dependencies: WorkflowsPollerDependencies) => WorkflowsPoller;
}

export function createWorkflowsWiring({
  config, notificationManager, spawnSession, linkedSession, log = console, homeDir = glimmervoidHomeDir(), github = createPrGh(homeDir), store, clock, sweepLeftovers, createPoller = createWorkflowsPoller,
}: WorkflowsWiringOptions) {
  const stateIo = createWorkflowsStateIo(path.join(homeDir, core.WORKFLOWS_STATE_FILENAME), log);
  const settings = () => core.resolveWorkflowsSettings(config.workflows);
  const isSpawnStillAllowed = ({ rule }: SpawnAction): boolean => {
    const resolved = settings();
    return resolved.ok && resolved.enabled && core.enabledWorkflowRules(resolved.rules).some((enabledRule) => enabledRule.id === rule.id);
  };
  const sessions = createWorkflowSessionQueue({ spawnSession, log, maxConcurrentSessions: () => core.workflowSessionLimit(settings()), isSpawnStillAllowed });
  let hasSweptLeftovers = false;
  const sweepLeftoversBeforeFirstStart = async (): Promise<void> => {
    if (hasSweptLeftovers || !sweepLeftovers) return;
    hasSweptLeftovers = true;
    await sweepLeftovers();
  };
  const teamName = () => core.workflowTeamName(config);
  const gate = () => core.workflowsShouldStart(settings());
  const runner = createLaneRunner<WorkflowsPoller>({
    tag: core.WORKFLOWS_LANE_ID,
    gate,
    cfgKey: () => JSON.stringify({ settings: settings(), teamName: teamName() }),
    emptyStatus: () => ({ type: 'workflows-status', ts: timeClock.nowMs(), configured: gate().start, reason: gate().reason ?? null }),
    createPoller: ({ onTickComplete }) => {
      const resolved = settings();
      return createPoller({
        rules: resolved.ok ? core.enabledWorkflowRules(resolved.rules) : [],
        areActionsEnabled: () => core.areWorkflowActionsEnabled(settings()),
        maxActionsPerPoll: core.DEFAULT_WORKFLOW_MAX_ACTIONS_PER_POLL,
        teamName: teamName(),
        github, store, log, onTickComplete, clock, firstTickDelayMs: bootStaggerDelay, beforeStart: sweepLeftoversBeforeFirstStart,
        readState: stateIo.readState, writeState: stateIo.writeState,
        notify: ({ sessionName, message }) => { notificationManager.trigger(sessionName, core.WORKFLOW_NOTIFY_CATEGORY, message); },
        startSession: sessions.enqueue,
        linkedSession,
      });
    },
  });
  store.subscribe('snapshot-changed', () => { runner.getPoller()?.tickSoon(); });
  return {
    startPoller: runner.startPoller,
    setWatcherProblem: runner.setWatcherProblem,
    restartIfConfigChanged(): void {
      if (!core.areWorkflowActionsEnabled(settings())) sessions.cancelSessions();
      runner.restartIfConfigChanged();
    },
    async stopPoller(): Promise<void> {
      await Promise.all([runner.stopPoller(), sessions.stop()]);
    },
  };
}
