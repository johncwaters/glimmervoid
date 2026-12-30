import * as core from './core/workflows-core.ts';
import type { PlannedWorkflowAction } from './core/workflows-core.ts';
import { mergedSinceDate } from './github/core/my-prs-core.ts';
import { GITHUB_RATE_LIMIT_WINDOW_MS } from './github/core/github-rate-limit-core.ts';
import { secondaryRateLimitWaitMs } from './lanes/core/lane-backoff.ts';
import { firstLine } from './lanes/ephemeral-session.ts';
import { createTickLoop } from './lanes/lane-runner.ts';
import type { LaneStatusRecord, SharedClock } from './lanes/lane-runner.ts';
import type { PrGh } from './github/pr-gh.ts';
import type { GithubLaneStore } from './github/github-store-wiring.ts';
import { storeReadingLaneClock } from './github/github-store-wiring.ts';
import { comparablePrKey } from '../shared/contracts/github-prs.ts';
import type { GithubPr } from '../shared/contracts/github-prs.ts';
import { prKey } from '../shared/contracts/github-ids.ts';
import { WorkflowsState } from '../shared/contracts/workflows.ts';
import type { WorkflowAction, WorkflowRule, WorkflowsState as WorkflowsStateType } from '../shared/contracts/workflows.ts';
import type { DeliverOptions, DeliveryOutcome } from '../session/core/input-delivery-core.ts';
import { errorMessage } from '../shared/text.ts';
import type { ClearIntervalFn, ClearTimeoutFn, SetIntervalFn, SetTimeoutFn } from '../shared/timer-deps.ts';
import { clock as timeClock } from '../shared/clock.ts';

const WORKFLOWS_RATE_LIMIT_RESOURCES = ['graphql'] as const;

type SpawnPlannedAction = PlannedWorkflowAction & { action: Extract<WorkflowAction, { type: 'spawn' }> };
type DeliverPlannedAction = PlannedWorkflowAction & { action: Extract<WorkflowAction, { type: 'deliver' }> };
type SpawnSession = (planned: SpawnPlannedAction, signal: AbortSignal) => Promise<void>;

export interface WorkflowPasteTarget {
  readonly hasLivePty?: boolean;
  deliver(text: string, options: DeliverOptions): DeliveryOutcome;
  hasPendingPaste(): boolean;
  holdsUnsentServerText?(): boolean;
}

function deliverContextFor(githubPr: GithubPr | undefined, updatedThreadIds: readonly string[] | undefined) {
  if (!githubPr) return undefined;
  if (!updatedThreadIds || updatedThreadIds.length === 0) return { failingChecks: githubPr.checks.failing, threads: githubPr.threads };
  const updatedIds = new Set(updatedThreadIds);
  return { failingChecks: githubPr.checks.failing, threads: githubPr.threads.filter((thread) => updatedIds.has(thread.id)) };
}

function deliverWorkflowAction({
  planned, deliveries, githubPrsByKey, linkedSession, log,
}: {
  planned: DeliverPlannedAction;
  deliveries: Readonly<Record<string, string>>;
  githubPrsByKey: ReadonlyMap<string, GithubPr>;
  linkedSession: (pullRequestKey: string) => WorkflowPasteTarget | null;
  log: Pick<Console, 'warn'>;
}): Record<string, string> | null {
  const { action, event, rule } = planned;
  if (!core.shouldDeliverWorkflowAction(deliveries, rule.id, event)) return null;
  const pullRequestKey = prKey(event.pr.repo, event.pr.number);
  const session = linkedSession(pullRequestKey);
  if (!session || session.hasLivePty === false) {
    log.warn(`[${core.WORKFLOWS_LANE_ID}] ${rule.id} skipped deliver for ${pullRequestKey}: no live session is linked`);
    return null;
  }
  if (session.hasPendingPaste() || session.holdsUnsentServerText?.()) {
    log.warn(`[${core.WORKFLOWS_LANE_ID}] ${rule.id} skipped deliver for ${pullRequestKey}: linked session already has a pending paste`);
    return null;
  }
  const githubPr = githubPrsByKey.get(comparablePrKey(event.pr));
  const prompt = core.workflowDeliverPrompt(event, deliverContextFor(githubPr, event.updatedThreadIds));
  const outcome = session.deliver(prompt, { when: 'idle', submit: action.submit, origin: 'system' });
  if (!outcome.ok) {
    log.warn(`[${core.WORKFLOWS_LANE_ID}] ${rule.id} could not deliver to linked session for ${pullRequestKey} (${outcome.reason})`);
    return null;
  }
  return core.withWorkflowDelivery(deliveries, rule.id, event);
}

async function runWorkflowActions({
  planned, repos, deliveries, githubPrsByKey, areActionsEnabled, notify, startSession, linkedSession, github, log,
}: {
  planned: readonly PlannedWorkflowAction[];
  repos: WorkflowsStateType['repos'];
  deliveries: Readonly<Record<string, string>>;
  githubPrsByKey: ReadonlyMap<string, GithubPr>;
  areActionsEnabled?: () => boolean;
  notify: (notification: { sessionName: string; message: string }) => void;
  startSession: (planned: SpawnPlannedAction) => void;
  linkedSession: (pullRequestKey: string) => WorkflowPasteTarget | null;
  github: Pick<PrGh, 'addPrLabel' | 'commentOnPr'>;
  log: Pick<Console, 'warn'>;
}): Promise<{ repos: WorkflowsStateType['repos']; deliveries: Record<string, string> }> {
  let reposToSave = repos;
  let deliveriesToSave = { ...deliveries };
  for (const plannedAction of planned) {
    if (areActionsEnabled?.() === false) break;
    const { action, event, rule } = plannedAction;
    if (action.type === 'notify') {
      notify(core.workflowNotification(plannedAction));
      continue;
    }
    if (action.type === 'spawn') {
      startSession({ ...plannedAction, action });
      continue;
    }
    if (action.type === 'deliver') {
      const nextDeliveries = deliverWorkflowAction({ planned: { ...plannedAction, action }, deliveries: deliveriesToSave, githubPrsByKey, linkedSession, log });
      if (nextDeliveries !== null) deliveriesToSave = nextDeliveries;
      continue;
    }
    const target = { repo: event.pr.repo, number: event.pr.number };
    const outcome = action.type === 'label'
      ? await github.addPrLabel({ ...target, name: action.name })
      : await github.commentOnPr({ ...target, body: action.body });
    if (!outcome.ok) {
      log.warn(`[${core.WORKFLOWS_LANE_ID}] ${rule.id} could not ${action.type} ${event.pr.repo}#${event.pr.number}: ${firstLine(outcome.err)}`);
      continue;
    }
    if (action.type === 'comment') reposToSave = core.withOwnPostedComment(reposToSave, event.pr);
  }
  return { repos: reposToSave, deliveries: core.pruneWorkflowDeliveries(deliveriesToSave, reposToSave) };
}

export function createWorkflowSessionQueue({ spawnSession, log = console, maxConcurrentSessions = () => core.DEFAULT_WORKFLOW_MAX_CONCURRENT_SESSIONS, isSpawnStillAllowed = () => true }: {
  spawnSession: SpawnSession; log?: Pick<Console, 'warn'>; maxConcurrentSessions?: () => number; isSpawnStillAllowed?: (planned: SpawnPlannedAction) => boolean;
}) {
  const pendingSessions = new Set<Promise<void>>();
  const deferredSpawnsByKey = new Map<string, SpawnPlannedAction>();
  const shutdownController = new AbortController();
  let activeSessionsController = new AbortController();

  function launchSession(planned: SpawnPlannedAction): void {
    const pending = spawnSession(planned, AbortSignal.any([shutdownController.signal, activeSessionsController.signal]))
      .catch((error: unknown) => log.warn(`[${core.WORKFLOWS_LANE_ID}] ${planned.rule.id} session failed: ${firstLine(errorMessage(error))}`))
      .finally(() => {
        pendingSessions.delete(pending);
        startDeferredSessions();
      });
    pendingSessions.add(pending);
  }

  function startDeferredSessions(): void {
    while (!shutdownController.signal.aborted && core.hasFreeWorkflowSessionSlot(pendingSessions.size, maxConcurrentSessions())) {
      const nextDeferred = deferredSpawnsByKey.entries().next();
      if (nextDeferred.done) return;
      const [queueKey, planned] = nextDeferred.value;
      deferredSpawnsByKey.delete(queueKey);
      if (!isSpawnStillAllowed(planned)) {
        log.warn(`[${core.WORKFLOWS_LANE_ID}] ${planned.rule.id} session for ${planned.event.pr.repo}#${planned.event.pr.number} was discarded because workflows or its rule are turned off`);
        continue;
      }
      launchSession(planned);
    }
  }

  function enqueue(planned: SpawnPlannedAction): void {
    if (shutdownController.signal.aborted) return;
    const queueKey = core.workflowSpawnQueueKey(planned);
    const prLabel = `${planned.event.pr.repo}#${planned.event.pr.number}`;
    const isQueueFull = !deferredSpawnsByKey.has(queueKey) && deferredSpawnsByKey.size >= core.MAX_DEFERRED_WORKFLOW_SPAWNS;
    if (isQueueFull) {
      log.warn(`[${core.WORKFLOWS_LANE_ID}] ${planned.rule.id} session for ${prLabel} was dropped because ${core.MAX_DEFERRED_WORKFLOW_SPAWNS} workflow sessions already wait`);
      return;
    }
    deferredSpawnsByKey.set(queueKey, planned);
    const sessionLimit = maxConcurrentSessions();
    const isDeferred = deferredSpawnsByKey.size > 1 || !core.hasFreeWorkflowSessionSlot(pendingSessions.size, sessionLimit);
    if (isDeferred) log.warn(`[${core.WORKFLOWS_LANE_ID}] ${planned.rule.id} session for ${prLabel} waits for one of ${sessionLimit} running workflow sessions to finish`);
    startDeferredSessions();
  }

  async function stop(): Promise<void> {
    shutdownController.abort();
    deferredSpawnsByKey.clear();
    await Promise.allSettled([...pendingSessions]);
  }

  function cancelSessions(): void {
    deferredSpawnsByKey.clear();
    activeSessionsController.abort();
    activeSessionsController = new AbortController();
  }

  return { enqueue, stop, cancelSessions };
}

interface WorkflowsPollerDependencies {
  rules: readonly WorkflowRule[];
  areActionsEnabled?: () => boolean;
  teamName: string | null;
  maxActionsPerPoll?: number;
  github: Pick<PrGh, 'addPrLabel' | 'commentOnPr'>;
  store: Pick<GithubLaneStore, 'registerWatch' | 'unregisterWatch' | 'getSnapshot' | 'requestViewer' | 'rateLimitWaitMs'>;
  readState: () => Promise<WorkflowsStateType | null>;
  writeState: (state: WorkflowsStateType) => Promise<void>;
  notify: (notification: { sessionName: string; message: string }) => void;
  startSession: (planned: SpawnPlannedAction) => void;
  linkedSession?: (pullRequestKey: string) => WorkflowPasteTarget | null;
  onTickComplete: (status: LaneStatusRecord) => void;
  now?: () => number;
  intervalMinutes?: number;
  setIntervalFn?: SetIntervalFn;
  clearIntervalFn?: ClearIntervalFn;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  clock?: SharedClock;
  firstTickDelayMs?: () => number;
  beforeStart?: () => Promise<void>;
  log?: Pick<Console, 'warn'>;
}

export function createWorkflowsPoller(dependencies: WorkflowsPollerDependencies) {
  const { rules, teamName, maxActionsPerPoll = core.DEFAULT_WORKFLOW_MAX_ACTIONS_PER_POLL, github, store, notify, startSession, linkedSession = () => null, onTickComplete, now = timeClock.nowMs, intervalMinutes = core.WORKFLOWS_POLL_INTERVAL_MINUTES, log = console } = dependencies;
  let snapshot: WorkflowsStateType = core.emptyWorkflowsState();
  let stateLoad: Promise<void> | null = null;
  let viewer: string | null = null;
  let hasLookedUpViewer = false;
  let pollingError: string | null = null;
  const watches = new Map<string, string>();
  const isViewerNeeded = rules.some((rule) => rule.enabled && rule.filters.mine === true);

  function registerWatches(polledAtMs: number): void {
    const mergedSince = mergedSinceDate(polledAtMs);
    const nextWatches = new Map<string, string>();
    for (const repo of core.watchedWorkflowRepos(rules)) {
      const { openWatchName, mergedWatchName } = core.workflowRepoWatchNames(repo);
      nextWatches.set(openWatchName, `is:open repo:${repo} sort:updated-desc`);
      nextWatches.set(mergedWatchName, `is:merged repo:${repo} merged:>=${mergedSince} sort:updated-desc`);
    }
    for (const name of watches.keys()) {
      if (!nextWatches.has(name)) store.unregisterWatch(name);
    }
    for (const [name, qualifiers] of nextWatches) {
      if (watches.get(name) === qualifiers) continue;
      store.registerWatch({ name, qualifiers, needsDetail: true, maxMembers: 50, intervalMs: core.WORKFLOWS_POLL_INTERVAL_MINUTES * 60_000 });
    }
    watches.clear();
    for (const [name, qualifiers] of nextWatches) watches.set(name, qualifiers);
  }

  function loadState(): Promise<void> {
    stateLoad ??= dependencies.readState().then((state) => { snapshot = state ?? core.emptyWorkflowsState(); });
    return stateLoad;
  }

  function publishStatus(): void {
    const { nextAttemptAt, retry, isRefreshing, refreshNotice } = loop.scheduleStatus();
    onTickComplete({ type: 'workflows-status', ts: now(), configured: true, error: pollingError, nextAttemptAt, retry, isRefreshing, refreshNotice });
  }

  const loop = createTickLoop({
    tag: core.WORKFLOWS_LANE_ID, intervalMs: intervalMinutes * 60000, now, log, clock: storeReadingLaneClock(dependencies.clock), firstTickDelayMs: dependencies.firstTickDelayMs,
    setIntervalFn: dependencies.setIntervalFn, clearIntervalFn: dependencies.clearIntervalFn, setTimeoutFn: dependencies.setTimeoutFn, clearTimeoutFn: dependencies.clearTimeoutFn,
    rateLimitWaitMs: () => store.rateLimitWaitMs(now(), WORKFLOWS_RATE_LIMIT_RESOURCES),
    onScheduleChange: publishStatus,
    backoffMaxMs: GITHUB_RATE_LIMIT_WINDOW_MS,
    tick: async () => {
      try {
        return await runTick();
      } catch (error: unknown) {
        pollingError = errorMessage(error);
        return failedOutcome(pollingError);
      }
    },
  });

  async function failedOutcome(errorText: string) {
    const rateLimitWaitMs = await store.rateLimitWaitMs(now(), WORKFLOWS_RATE_LIMIT_RESOURCES) ?? secondaryRateLimitWaitMs(errorText);
    return rateLimitWaitMs === null ? { failed: true, error: errorText } : { failed: true, retryAfterMs: rateLimitWaitMs, error: errorText };
  }

  async function runTick() {
    await loadState();
    if (loop.isStopped() || dependencies.areActionsEnabled?.() === false) return { failed: false };
    if (isViewerNeeded && !hasLookedUpViewer) {
      const viewerRead = await store.requestViewer('no-wait');
      if (viewerRead.isRateLimited) return { failed: true, retryAfterMs: viewerRead.waitMs, error: 'GitHub rate limit reached before your account could be looked up.' };
      viewer = viewerRead.value;
      hasLookedUpViewer = viewer !== null;
    }
    if (isViewerNeeded && !hasLookedUpViewer) {
      pollingError = 'Could not look up your GitHub account.';
      return failedOutcome(pollingError);
    }
    if (loop.isStopped()) return { failed: false };
    const polledAtMs = now();
    registerWatches(polledAtMs);
    const githubSnapshot = store.getSnapshot();
    const nextRepos: WorkflowsStateType['repos'] = {};
    const githubPrsByKey = new Map<string, GithubPr>();
    const searchErrors: string[] = [];
    const watchedRepos = core.watchedWorkflowRepos(rules);
    for (const repo of watchedRepos) {
      const repoKey = core.workflowRepoKey(repo);
      const previousRepo = snapshot.repos[repoKey];
      const { openWatchName, mergedWatchName } = core.workflowRepoWatchNames(repo);
      const openWatch = githubSnapshot.watches[openWatchName];
      const mergedWatch = githubSnapshot.watches[mergedWatchName];
      const keys = new Set([...(openWatch?.keys ?? []), ...(mergedWatch?.keys ?? [])]);
      const isRepoLoaded = openWatch?.isLoaded === true && mergedWatch?.isLoaded === true;
      if (githubSnapshot.freshness.error !== null) searchErrors.push(`${repo}: ${githubSnapshot.freshness.error}`);
      if (githubSnapshot.freshness.error !== null || !isRepoLoaded) {
        if (previousRepo) nextRepos[repoKey] = previousRepo;
        continue;
      }
      const prs = [...keys].flatMap((key) => {
        const pr = githubSnapshot.prs[key];
        if (!pr) return [];
        githubPrsByKey.set(comparablePrKey(pr), pr);
        return [core.workflowPrFromGithubPr(pr)];
      });
      const hasEveryPr = prs.length === keys.size;
      const isComplete = openWatch?.isComplete === true && mergedWatch?.isComplete === true && hasEveryPr;
      nextRepos[repoKey] = core.nextRepoSnapshot(previousRepo, prs, isComplete, polledAtMs);
    }
    const events = core.diffPrEvents(snapshot.repos, nextRepos);
    const { planned, droppedCount, refusedSpawnCount, refusedDeliverCount } = core.matchRules(events, rules, { viewer, teamName }, maxActionsPerPoll);
    if (droppedCount > 0) log.warn(`[${core.WORKFLOWS_LANE_ID}] ${droppedCount} actions over the cap of ${maxActionsPerPoll} per poll were not run`);
    if (refusedSpawnCount > 0) log.warn(`[${core.WORKFLOWS_LANE_ID}] ${refusedSpawnCount} spawn actions on pull requests from forks were refused because their rule does not restrict authors or set mine`);
    if (refusedDeliverCount > 0) log.warn(`[${core.WORKFLOWS_LANE_ID}] ${refusedDeliverCount} deliver actions with submit on pull requests from forks were refused`);
    const saved = await runWorkflowActions({
      planned, repos: nextRepos, deliveries: snapshot.deliveries, githubPrsByKey,
      areActionsEnabled: dependencies.areActionsEnabled, notify, startSession, linkedSession, github, log,
    });
    snapshot = WorkflowsState.parse(saved);
    await dependencies.writeState(snapshot);
    pollingError = searchErrors.length > 0 ? searchErrors.join('; ') : null;
    if (watchedRepos.length > 0 && searchErrors.length === watchedRepos.length) return failedOutcome(pollingError ?? '');
    return { failed: false };
  }

  let lifecycle: 'created' | 'started' = 'created';
  registerWatches(now());

  return {
    async start(): Promise<void> {
      await loop.start(dependencies.beforeStart ?? null);
      lifecycle = 'started';
    },
    async stop(): Promise<void> {
      await loop.stop();
      for (const name of watches.keys()) store.unregisterWatch(name);
      watches.clear();
    },
    tick: loop.tick,
    tickSoon: () => { if (lifecycle === 'started') loop.tickSoon(); },
  };
}

export type WorkflowsPoller = ReturnType<typeof createWorkflowsPoller>;
export type { SpawnSession, WorkflowsPollerDependencies };
