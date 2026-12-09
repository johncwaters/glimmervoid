import { EventEmitter } from 'node:events';
import type { GithubPr, GithubPrDetailNode, GithubPrLightSearchNode, GithubPrsFrame } from '../../shared/contracts/github-prs.ts';
import type { GithubPollingRefreshResult } from '../../shared/contracts/github-polling.ts';
import type { MyPrThreadNode } from '../../shared/contracts/my-prs.ts';
import { comparablePrKey } from '../../shared/contracts/github-prs.ts';
import type { PrGh } from './pr-gh.ts';
import { NO_GITHUB_SOURCE_TEXT } from './github-source.ts';
import type { GithubSourceKind } from './github-source.ts';
import type { SharedClock, TickOutcome } from '../lanes/lane-runner.ts';
import { nextRetrySchedule, secondaryRateLimitWaitMs, shouldSkipTick } from '../lanes/core/lane-backoff.ts';
import { GITHUB_RATE_LIMIT_WINDOW_MS, githubStoreRateLimitedError } from './core/github-rate-limit-core.ts';
import { hasUnresolvedThreads } from './core/my-prs-core.ts';
import { applyGithubPrDetails, GITHUB_STORE_BEHIND_INTERVAL_MS, githubPrChangeSet, githubPrsWithChangedBehindCounts, githubStoreCacheEvictionKey, githubStoreFixedLightIntervalMsByKey, githubStoreLightIntervalMs, githubStorePrReference, githubStoreWatchNodes, githubStoreWatchesWithGroupMates, githubStoreWatchUnion, isGithubStoreFixedLightDue, isGithubStoreMembershipDue, isGithubStorePollDue, normalizeGithubPr } from './core/github-store-core.ts';
import type { SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import { errorMessage } from '../../shared/text.ts';
import { withGithubTrigger } from './github-call-scope.ts';
import { coveredProbeKey, githubStoreProbes, watchProbeId } from './github-store-probes.ts';
import type { GithubStorePoll, GithubStoreProbeInputs } from './github-store-probes.ts';
import type { Probe } from '../../shared/contracts/watcher-link.ts';

interface GithubStoreWatch {
  name: string;
  qualifiers: string;
  needsDetail: boolean;
  maxMembers?: number;
  intervalMs?: number;
  group?: string;
}

interface GithubStoreDependencies {
  github: Pick<PrGh, 'searchPrsLight' | 'prsLightByKey' | 'prDetails' | 'notificationsSince' | 'behindCounts' | 'reviewThreadsBatch' | 'rateLimitWaitMs' | 'viewPr' | 'prDiff' | 'prHead'> & Partial<Pick<PrGh, 'sourceKind' | 'teamReviewCompare' | 'teamReviewThreads' | 'viewer' | 'viewerTeams' | 'teamProfile' | 'teamMembers' | 'listMergedPrs' | 'reviewCaseData' | 'compareCommits' | 'viewIssue'>>;
  now: () => number;
  isDashboardConnected: () => boolean;
  exclusive: SharedClock['exclusive'];
  setTimeoutFn: SetTimeoutFn;
  log: Pick<Console, 'warn'>;
}

type GithubStoreSnapshot = Pick<GithubPrsFrame, 'prs' | 'freshness'>;
type GithubStoreReadMode = 'wait' | 'no-wait' | 'priority';
export type GithubStoreRead<Value> = ({ isRateLimited: false; value: Value } | { isRateLimited: true; waitMs: number }) & { queueWaitMs?: number; readMs?: number };
type GithubStorePollDue = 'by-timer' | GithubStorePoll;
type WatchState = GithubStoreWatch & { nodes: readonly GithubPrLightSearchNode[]; returnedKeys: readonly string[]; returnedCount: number; totalCount: number; isComplete: boolean; isLoaded: boolean; lastMembershipPolledAt: number | null; membershipRevision: number };

const REFRESH_DEBOUNCE_MS = 5_000;
const DEFAULT_NOTIFICATIONS_INTERVAL_MS = 60_000;
const RATE_LIMIT_RESOURCES = ['graphql', 'core'] as const;

export { githubStoreRateLimitedError };

export function createGithubStorePoller({ github, now, isDashboardConnected, exclusive, setTimeoutFn, log }: GithubStoreDependencies) {
  const events = new EventEmitter<{
    change: [key: string, pr: GithubPr | null];
    'snapshot-changed': [snapshot: ReturnType<typeof getSnapshot>];
    'watches-changed': [];
  }>();
  const watches = new Map<string, WatchState>();
  const watchedKeysByOwner = new Map<string, Set<string>>();
  const requestedRefreshKeys = new Set<string>();
  let refreshFlushTimer: TimerHandle | null = null;
  const prViewsByHead = new Map<string, NonNullable<Awaited<ReturnType<PrGh['viewPr']>>>>();
  const diffsByHead = new Map<string, string>();
  const teamReviewComparisonsByHeads = new Map<string, Extract<Awaited<ReturnType<PrGh['teamReviewCompare']>>, { ok: true }>>();
  let viewerLogin: string | null = null;
  let coveredProbeKeys: ReadonlySet<string> = new Set();
  let prs: GithubStoreSnapshot['prs'] = {};
  let lightByKey = new Map<string, GithubPrLightSearchNode>();
  let membershipRevision = 0;
  let lastLightPolledAt: number | null = null;
  const lastLightPolledAtByKey = new Map<string, number>();
  let lastNotificationsPolledAt: number | null = null;
  let lastBehindPolledAt: number | null = null;
  let notificationsIntervalMs = DEFAULT_NOTIFICATIONS_INTERVAL_MS;
  let notificationsLastModified: string | undefined;
  let isNotificationsDisabled = false;
  let lastSourceKind: GithubSourceKind = 'gh';
  let lastRefreshedAt: number | null = null;
  let pollingError: string | null = null;
  let backoffUntil = 0;
  let rateLimitedUntil = 0;
  let failureStreak = 0;
  let quickRetryCount = 0;
  const unavailableKeys = new Set<string>();

  function getSnapshot() {
    const watchSnapshots = Object.fromEntries([...watches].map(([name, watch]) => [name, {
      keys: watch.returnedKeys,
      returnedCount: watch.returnedCount, totalCount: watch.totalCount, isComplete: watch.isComplete, isLoaded: watch.isLoaded,
    }]));
    return { prs, freshness: { lastRefreshedAt, error: pollingError }, watches: watchSnapshots };
  }

  function registerWatch(watch: GithubStoreWatch): void {
    const previous = watches.get(watch.name);
    if (previous?.qualifiers === watch.qualifiers && previous.maxMembers === watch.maxMembers && previous.intervalMs === watch.intervalMs && previous.group === watch.group) {
      if (previous.needsDetail === watch.needsDetail) return;
      previous.needsDetail = watch.needsDetail;
      lastLightPolledAt = null;
      return;
    }
    watches.set(watch.name, { ...watch, nodes: [], returnedKeys: [], returnedCount: 0, totalCount: 0, isComplete: false, isLoaded: false, lastMembershipPolledAt: null, membershipRevision });
    lastLightPolledAt = null;
    events.emit('watches-changed');
  }

  function unregisterWatch(name: string): void {
    watches.delete(name);
    lastLightPolledAt = null;
    events.emit('watches-changed');
  }

  function setWatchedKeys(owner: string, keys: readonly string[]): void {
    const validKeys = keys.flatMap((key) => {
      const reference = githubStorePrReference(key);
      return reference ? [comparablePrKey(reference)] : [];
    });
    const previousKeys = watchedKeysByOwner.get(owner) ?? new Set<string>();
    const nextKeys = new Set(validKeys);
    if (nextKeys.size === previousKeys.size && [...nextKeys].every((key) => previousKeys.has(key))) return;
    watchedKeysByOwner.delete(owner);
    for (const key of validKeys) unavailableKeys.delete(key);
    if (validKeys.length > 0) watchedKeysByOwner.set(owner, nextKeys);
    lastLightPolledAt = null;
    events.emit('watches-changed');
  }

  function publishChanges(details: readonly GithubPr[], removedKeys: readonly string[], previousError: string | null, hasWatchChanges = false): void {
    if (details.length === 0 && removedKeys.length === 0 && pollingError === previousError && !hasWatchChanges) return;
    for (const key of removedKeys) events.emit('change', key, null);
    for (const pr of details) events.emit('change', pr.key, pr);
    events.emit('snapshot-changed', getSnapshot());
  }

  function recordFailure(error: unknown): TickOutcome {
    pollingError = errorMessage(error);
    failureStreak += 1;
    const retryAfterMs = secondaryRateLimitWaitMs(pollingError) ?? undefined;
    const schedule = nextRetrySchedule({ failureStreak, quickRetryCount, quickRetries: true, retryAfterMs, baseMs: 60_000, maxMs: GITHUB_RATE_LIMIT_WINDOW_MS, random: () => 1 });
    if (schedule.retry) quickRetryCount += 1;
    backoffUntil = now() + schedule.waitMs;
    rateLimitedUntil = retryAfterMs === undefined ? 0 : backoffUntil;
    log.warn(`[github-store] ${pollingError}`);
    return { failed: true, retryAfterMs: schedule.waitMs, error: pollingError };
  }

  function withoutGithubSource(isRequested: boolean): TickOutcome {
    pollingError = NO_GITHUB_SOURCE_TEXT;
    return isRequested ? { failed: true, error: pollingError } : { failed: false };
  }

  function recordReadFailure(error: unknown): void {
    log.warn(`[github-store] ${errorMessage(error)}`);
  }

  function warnUnreadable(key: string): void {
    log.warn(`[github-store] ${key} unreadable this refresh; keeping the last copy`);
  }

  function setOrDropLight(key: string, previousLight: GithubPrLightSearchNode | undefined): void {
    if (previousLight) {
      lightByKey.set(key, previousLight);
      return;
    }
    lightByKey.delete(key);
  }

  function recordSuccess(): void {
    pollingError = null;
    failureStreak = 0;
    quickRetryCount = 0;
    backoffUntil = 0;
    rateLimitedUntil = 0;
  }

  async function fetchDetails(keys: readonly string[]) {
    if (keys.length === 0) return { details: [], nodes: [], goneKeys: [], unreadableKeys: [] };
    const references = keys.flatMap((key) => {
      const reference = githubStorePrReference(key);
      return reference ? [reference] : [];
    });
    const detailRead = await github.prDetails(references);
    const foundNodeByKey = new Map(keys.flatMap((key): [string, GithubPrDetailNode][] => {
      const node = detailRead.byKey.get(key);
      return node ? [[key, node]] : [];
    }));
    const goneKeys = keys.filter((key) => detailRead.goneKeys.has(key));
    for (const key of goneKeys) unavailableKeys.add(key);
    const openNodes = [...foundNodeByKey.values()].filter((node) => node.state === 'OPEN');
    const behindCounts = openNodes.length === 0 ? new Map<string, number | null>() : await github.behindCounts(openNodes.map((node) => ({ repo: node.repository.nameWithOwner, number: node.number, headSha: node.headRefOid })));
    const threadedNodes = openNodes.filter(hasUnresolvedThreads);
    const threadsByPr = threadedNodes.length === 0 ? new Map<string, MyPrThreadNode[]>() : await github.reviewThreadsBatch(threadedNodes.map((node) => ({ repo: node.repository.nameWithOwner, number: node.number })));
    const comparableBehindCounts = new Map([...behindCounts].map(([key, count]) => [key.toLowerCase(), count]));
    const comparableThreads = new Map([...threadsByPr].map(([key, threads]) => [key.toLowerCase(), threads]));
    const isFullyRead = (node: GithubPrDetailNode) => {
      if (node.state !== 'OPEN') return true;
      const key = comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number });
      return comparableBehindCounts.has(key) && (!hasUnresolvedThreads(node) || comparableThreads.has(key));
    };
    const readNodeByKey = new Map([...foundNodeByKey].filter(([, node]) => isFullyRead(node)));
    const nodes = [...readNodeByKey.values()];
    for (const node of nodes) unavailableKeys.delete(comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }));
    const unreadableKeys = keys.filter((key) => !readNodeByKey.has(key) && !detailRead.goneKeys.has(key));
    for (const key of unreadableKeys) warnUnreadable(key);
    const details = nodes.map((node) => {
      const key = comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number });
      return normalizeGithubPr(node, node.state === 'OPEN' ? comparableBehindCounts.get(key) ?? null : null, comparableThreads.get(key) ?? []);
    });
    return { details, nodes, goneKeys, unreadableKeys };
  }

  function watchedKeys(): Set<string> {
    return new Set([...watchedKeysByOwner.values()].flatMap((keys) => [...keys]));
  }

  function isWatchMembershipDue(watch: WatchState, tickStartedAt: number): boolean {
    if (watch.intervalMs === undefined && watch.membershipRevision !== membershipRevision) return true;
    return isGithubStoreMembershipDue(watch.lastMembershipPolledAt, tickStartedAt, isDashboardConnected(), watch.intervalMs);
  }

  function isWatchCovered(watch: WatchState): boolean {
    return watch.isLoaded && [...coveredProbeKeys].some((key) => key.startsWith(`${watchProbeId(watch.name)}\n`));
  }

  function watcherCoverage() {
    const compiledProbes = githubStoreProbes(probeInputs());
    const areAllCovered = (idPrefix: string) => compiledProbes.filter((probe) => probe.id.startsWith(idPrefix)).every((probe) => coveredProbeKeys.has(coveredProbeKey(probe)));
    const knownKeys = [...watchedKeys()];
    return {
      isLightCovered: areAllCovered('github:light:') && knownKeys.every((key) => lightByKey.has(key) || unavailableKeys.has(key)),
      isBehindCovered: areAllCovered('github:behind:'),
      isNotificationsCovered: compiledProbes.some((probe) => probe.id === 'github:notifications' && coveredProbeKeys.has(coveredProbeKey(probe))),
    };
  }

  async function pollLight(tickStartedAt: number, watchNames: ReadonlySet<string> | undefined, due: GithubStorePollDue, isLightCovered: boolean) {
    const watchResults: { watch: WatchState; nodes: readonly GithubPrLightSearchNode[]; returnedNodes: readonly GithubPrLightSearchNode[]; returnedKeys: readonly string[]; returnedCount: number; totalCount: number; isComplete: boolean }[] = [];
    let hasWatchChanges = false;
    const pollMembershipRevision = membershipRevision;
    const timerDueWatchNames = [...watches.values()].filter((watch) => due === 'by-timer' && isWatchMembershipDue(watch, tickStartedAt) && !isWatchCovered(watch)).map((watch) => watch.name);
    const searchedWatchNames = githubStoreWatchesWithGroupMates(watches.values(), watchNames ?? timerDueWatchNames);
    for (const watch of watches.values()) {
      if (!searchedWatchNames.has(watch.name)) continue;
      const search = await github.searchPrsLight(watch.qualifiers, watch.maxMembers);
      if (!search.ok) throw new Error(search.error);
      const nodes = watch.maxMembers === undefined ? githubStoreWatchNodes(watch.nodes, search.items, search.isComplete) : search.items;
      const returnedKeys = search.items.map((node) => comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }));
      const returnedCount = search.items.length;
      const totalCount = search.totalCount ?? returnedCount + Number(!search.isComplete);
      hasWatchChanges ||= !watch.isLoaded || watch.returnedCount !== returnedCount || watch.totalCount !== totalCount || watch.isComplete !== search.isComplete
        || watch.returnedKeys.length !== returnedKeys.length || watch.returnedKeys.some((key, index) => key !== returnedKeys[index]);
      watchResults.push({ watch, nodes, returnedNodes: search.items, returnedKeys, returnedCount, totalCount, isComplete: search.isComplete });
    }
    const explicitlyWatchedKeys = watchedKeys();
    const refreshedByName = new Map(watchResults.map((refreshed) => [refreshed.watch.name, refreshed]));
    const unchangedWatches = [...watches.values()].filter((watch) => !refreshedByName.has(watch.name));
    const unionWatches = [
      ...unchangedWatches,
      ...watchResults.map(({ watch, nodes }) => ({ ...watch, nodes })),
    ];
    const union = githubStoreWatchUnion(unionWatches, explicitlyWatchedKeys, lightByKey);
    const knownKeys = new Set([...union.lightByKey.keys(), ...explicitlyWatchedKeys]);
    const isDefaultLightDue = due === 'light' || isGithubStorePollDue(lastLightPolledAt, tickStartedAt, githubStoreLightIntervalMs(isDashboardConnected()));
    const fixedIntervalMsByKey = githubStoreFixedLightIntervalMsByKey(unionWatches, explicitlyWatchedKeys);
    const keysToRead = [...knownKeys].filter((key) => {
      if (due === 'light') return true;
      if (watchNames && unionWatches.some((watch) => searchedWatchNames.has(watch.name) && watch.nodes.some((node) => comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }) === key))) return true;
      if (due === 'by-timer' && isLightCovered) return !lightByKey.has(key);
      if (fixedIntervalMsByKey.has(key)) return isGithubStoreFixedLightDue(key, fixedIntervalMsByKey, lastLightPolledAtByKey, tickStartedAt);
      return watchNames !== undefined || isDefaultLightDue || !lightByKey.has(key);
    });
    const references = keysToRead.flatMap((key) => {
      const reference = githubStorePrReference(key);
      return reference ? [reference] : [];
    });
    const lightRead = references.length > 0 ? await github.prsLightByKey(references) : { byKey: new Map<string, GithubPrLightSearchNode>(), goneKeys: new Set<string>() };
    const goneLightKeys = keysToRead.filter((key) => lightRead.goneKeys.has(key));
    const unreadableLightKeys = new Set(keysToRead.filter((key) => !lightRead.byKey.has(key) && !lightRead.goneKeys.has(key)));
    for (const key of unreadableLightKeys) warnUnreadable(key);
    const readKeys = new Set(keysToRead.filter((key) => !unreadableLightKeys.has(key)));
    const currentLightByKey = new Map([...lightByKey].filter(([key]) => knownKeys.has(key) && !readKeys.has(key)));
    const membershipLightKeys = new Set<string>();
    for (const refreshed of watchResults) {
      for (const node of refreshed.returnedNodes) {
        const key = comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number });
        membershipLightKeys.add(key);
        if (!readKeys.has(key)) currentLightByKey.set(key, node);
      }
    }
    for (const [key, node] of lightRead.byKey) currentLightByKey.set(key, node);
    const changes = githubPrChangeSet(lightByKey, [...currentLightByKey.values()]);
    const changedKeys = new Set(changes.detailKeys);
    for (const key of unavailableKeys) {
      if (!union.detailKeys.has(key)) unavailableKeys.delete(key);
    }
    const isMergeStateUnsettledAfterLightRead = (key: string) => (readKeys.has(key) || membershipLightKeys.has(key)) && prs[key]?.state === 'OPEN' && prs[key]?.mergeStateStatus === 'UNKNOWN';
    const detailKeys = [...union.detailKeys].filter((key) => currentLightByKey.has(key) && (changedKeys.has(key) || isMergeStateUnsettledAfterLightRead(key) || (!prs[key] && !unavailableKeys.has(key))));
    const { details, nodes, goneKeys: goneDetailKeys, unreadableKeys: unreadableDetailKeys } = await fetchDetails(detailKeys);
    for (const refreshed of watchResults) {
      if (watches.get(refreshed.watch.name) !== refreshed.watch) continue;
      Object.assign(refreshed.watch, { nodes: refreshed.nodes, returnedKeys: refreshed.returnedKeys, returnedCount: refreshed.returnedCount, totalCount: refreshed.totalCount, isComplete: refreshed.isComplete, isLoaded: true, lastMembershipPolledAt: tickStartedAt, membershipRevision: pollMembershipRevision });
    }
    const lightBeforeTick = lightByKey;
    lightByKey = changes.lightByKey;
    for (const node of nodes) lightByKey.set(comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }), node);
    for (const key of unreadableDetailKeys) setOrDropLight(key, lightBeforeTick.get(key));
    for (const key of goneLightKeys) unavailableKeys.add(key);
    const removedKeys = [...new Set([...changes.removedKeys, ...goneLightKeys.filter((key) => prs[key]), ...goneDetailKeys.filter((key) => prs[key])])];
    prs = applyGithubPrDetails(prs, details, removedKeys);
    for (const key of [...readKeys, ...membershipLightKeys]) lastLightPolledAtByKey.set(key, tickStartedAt);
    for (const key of lastLightPolledAtByKey.keys()) {
      if (!knownKeys.has(key)) lastLightPolledAtByKey.delete(key);
    }
    if (!watchNames && isDefaultLightDue) lastLightPolledAt = tickStartedAt;
    lastRefreshedAt = now();
    return { details, removedKeys, hasWatchChanges };
  }

  async function pollBehindCounts(tickStartedAt: number, refreshedKeys: ReadonlySet<string>): Promise<GithubPr[]> {
    const detailWatchKeys = new Set([...watches.values()].filter((watch) => watch.needsDetail)
      .flatMap((watch) => watch.nodes.map((node) => comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }))));
    const openPrs = Object.values(prs).filter((pr) => pr.state === 'OPEN' && detailWatchKeys.has(pr.key) && !refreshedKeys.has(pr.key));
    const behindCounts = openPrs.length === 0 ? new Map<string, number | null>() : await github.behindCounts(openPrs.map((pr) => ({ repo: pr.repo, number: pr.number, headSha: pr.headRefOid })));
    const changedPrs = githubPrsWithChangedBehindCounts(openPrs, new Map([...behindCounts].map(([key, count]) => [key.toLowerCase(), count])));
    const { details, nodes } = await fetchDetails(changedPrs.map((pr) => pr.key));
    for (const node of nodes) lightByKey.set(comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }), node);
    const refetchedKeys = new Set(details.map((pr) => pr.key));
    const refreshedPrs = [...details, ...changedPrs.filter((pr) => !refetchedKeys.has(pr.key))];
    prs = applyGithubPrDetails(prs, refreshedPrs, []);
    lastBehindPolledAt = tickStartedAt;
    return refreshedPrs;
  }

  async function pollNotifications(tickStartedAt: number): Promise<void> {
    const notifications = await github.notificationsSince(notificationsLastModified);
    lastNotificationsPolledAt = tickStartedAt;
    if (notifications.kind === 'forbidden') {
      isNotificationsDisabled = true;
      log.warn(`[github-store] notifications disabled until restart: ${notifications.message}`);
      return;
    }
    if (notifications.kind === 'error') throw new Error(notifications.message);
    notificationsLastModified = notifications.lastModified ?? notificationsLastModified;
    notificationsIntervalMs = Math.max(DEFAULT_NOTIFICATIONS_INTERVAL_MS, (notifications.pollIntervalSeconds ?? 0) * 1000);
    if (notifications.kind === 'unchanged') return;
    for (const key of notifications.prKeys) requestRefresh(key);
  }

  function tick(watchNames?: readonly string[], due: GithubStorePollDue = 'by-timer'): Promise<TickOutcome> {
    const isRequested = watchNames !== undefined || due !== 'by-timer';
    return exclusive(async () => {
      const tickStartedAt = now();
      if (isRequested && rateLimitedUntil > tickStartedAt) return { failed: true, retryAfterMs: rateLimitedUntil - tickStartedAt };
      if (!isRequested && shouldSkipTick({ now: tickStartedAt, backoffUntil })) return { failed: false, retryAfterMs: backoffUntil - tickStartedAt };
      const previousError = pollingError;
      let details: GithubPr[] = [];
      let removedKeys: string[] = [];
      let hasWatchChanges = false;
      let behindChangedPrs: GithubPr[] = [];
      try {
        const fixedIntervalMsByKey = githubStoreFixedLightIntervalMsByKey(watches.values(), watchedKeys());
        const isFixedLightDue = [...lightByKey.keys()].some((key) => isGithubStoreFixedLightDue(key, fixedIntervalMsByKey, lastLightPolledAtByKey, tickStartedAt));
        const isTimerDue = due === 'by-timer';
        const coverage = watcherCoverage();
        const isLightTimerDue = !coverage.isLightCovered && (isGithubStorePollDue(lastLightPolledAt, tickStartedAt, githubStoreLightIntervalMs(isDashboardConnected())) || isFixedLightDue);
        const isLightDue = watchNames !== undefined || due === 'light' || isTimerDue && (isLightTimerDue
          || [...watches.values()].some((watch) => isWatchMembershipDue(watch, tickStartedAt) && !isWatchCovered(watch)));
        const isNotificationsWanted = watchNames === undefined && !isNotificationsDisabled && (due === 'notifications' || isTimerDue && !coverage.isNotificationsCovered && isGithubStorePollDue(lastNotificationsPolledAt, tickStartedAt, notificationsIntervalMs));
        const isBehindDue = watchNames === undefined && (due === 'behind' || isTimerDue && !coverage.isBehindCovered && isGithubStorePollDue(lastBehindPolledAt, tickStartedAt, GITHUB_STORE_BEHIND_INTERVAL_MS));
        if (!isLightDue && !isNotificationsWanted && !isBehindDue) return { failed: false };
        lastSourceKind = await github.sourceKind?.() ?? 'gh';
        if (lastSourceKind === 'none') return withoutGithubSource(isRequested);
        const isNotificationsDue = isNotificationsWanted && lastSourceKind === 'gh';
        if (!isLightDue && !isNotificationsDue && !isBehindDue) return { failed: false };
        const rateLimitWaitMs = await github.rateLimitWaitMs(now(), RATE_LIMIT_RESOURCES);
        if (rateLimitWaitMs !== null && rateLimitWaitMs > 0) {
          backoffUntil = now() + rateLimitWaitMs;
          rateLimitedUntil = backoffUntil;
          return { failed: true, retryAfterMs: rateLimitWaitMs };
        }
        if (isLightDue) ({ details, removedKeys, hasWatchChanges } = await pollLight(tickStartedAt, watchNames ? new Set(watchNames) : undefined, due, coverage.isLightCovered));
        if (isBehindDue) behindChangedPrs = await pollBehindCounts(tickStartedAt, new Set(details.map((pr) => pr.key)));
        if (isNotificationsDue) await pollNotifications(tickStartedAt);
        recordSuccess();
        return { failed: false };
      } catch (error: unknown) {
        return recordFailure(error);
      } finally {
        publishChanges([...details, ...behindChangedPrs], removedKeys, previousError, hasWatchChanges);
      }
    }, { isPriority: isRequested });
  }

  function probeInputs(): GithubStoreProbeInputs {
    const explicitlyWatchedKeys = watchedKeys();
    const knownKeys = new Set([...githubStoreWatchUnion(watches.values(), explicitlyWatchedKeys, lightByKey).lightByKey.keys(), ...explicitlyWatchedKeys]);
    const detailWatchKeys = new Set([...watches.values()].filter((watch) => watch.needsDetail)
      .flatMap((watch) => watch.nodes.map((node) => comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }))));
    return {
      watches: [...watches.values()].map(({ name, qualifiers, maxMembers, intervalMs }) => ({ name, qualifiers, maxMembers, intervalMs })),
      knownPrs: [...knownKeys].sort().flatMap((key) => {
        const reference = githubStorePrReference(key);
        return reference ? [reference] : [];
      }),
      behindPrs: Object.values(prs).filter((pr) => pr.state === 'OPEN' && detailWatchKeys.has(pr.key)).sort((left, right) => left.key.localeCompare(right.key))
        .map((pr) => ({ repo: pr.repo, number: pr.number, headSha: pr.headRefOid })),
      viewerLogin,
      isNotificationsReadable: !isNotificationsDisabled && lastSourceKind === 'gh',
    };
  }

  function setCoveredProbes(probes: readonly Probe[]): void {
    coveredProbeKeys = new Set(probes.map(coveredProbeKey));
  }

  async function refreshWatches(names: readonly string[]): Promise<GithubPollingRefreshResult> {
    const outcome = await withGithubTrigger('refresh', () => tick(names));
    if (outcome.failed) return { ok: false, error: pollingError ?? 'GitHub rate limit asks to wait before refreshing.' };
    return { ok: true };
  }

  async function readWaitMs(resources: readonly string[]): Promise<number> {
    const rateLimitWaitMs = await github.rateLimitWaitMs(now(), resources);
    return Math.max(rateLimitedUntil - now(), rateLimitWaitMs ?? 0);
  }

  async function readWhenAllowed<Value>(read: () => Promise<Value>, canSkipWait: () => boolean = () => false, mode: GithubStoreReadMode = 'wait', resources: readonly string[] = RATE_LIMIT_RESOURCES): Promise<GithubStoreRead<Value>> {
    let queueWaitMs = 0;
    let readMs = 0;
    while (true) {
      const enqueuedAt = now();
      const attempt = await exclusive(async (): Promise<{ isReady: true; value: Value } | { isReady: false; waitMs: number }> => {
        queueWaitMs += now() - enqueuedAt;
        const waitMs = canSkipWait() ? 0 : await readWaitMs(resources);
        if (waitMs > 0) return { isReady: false, waitMs };
        const readStartedAt = now();
        try {
          return { isReady: true, value: await read() };
        } finally {
          readMs += now() - readStartedAt;
        }
      }, { isPriority: mode === 'priority' });
      if (attempt.isReady) return { isRateLimited: false, value: attempt.value, queueWaitMs, readMs };
      if (mode !== 'wait') return { isRateLimited: true, waitMs: attempt.waitMs, queueWaitMs, readMs };
      await new Promise<void>((resolve) => setTimeoutFn(resolve, attempt.waitMs));
    }
  }

  function flushRequestedRefreshes(): void {
    refreshFlushTimer = null;
    const requestedKeys = [...requestedRefreshKeys];
    requestedRefreshKeys.clear();
    const references = requestedKeys.flatMap((key) => {
      const reference = githubStorePrReference(key);
      return reference ? [reference] : [];
    });
    void withGithubTrigger('request', () => readWhenAllowed(async () => {
      const previousError = pollingError;
      const lightRead = await github.prsLightByKey(references);
      const unreadableLightKeys = requestedKeys.filter((key) => !lightRead.byKey.has(key) && !lightRead.goneKeys.has(key));
      for (const key of unreadableLightKeys) warnUnreadable(key);
      const readKeys = requestedKeys.filter((key) => !unreadableLightKeys.includes(key));
      const previousLightByKey = new Map(readKeys.flatMap((key): [string, GithubPrLightSearchNode][] => {
        const previousLight = lightByKey.get(key);
        return previousLight ? [[key, previousLight]] : [];
      }));
      const changes = githubPrChangeSet(previousLightByKey, readKeys.flatMap((key) => lightRead.byKey.get(key) ?? []));
      const unknownReadKeys = readKeys.filter((key) => lightRead.byKey.has(key) && !prs[key]);
      const { details, nodes, goneKeys, unreadableKeys } = await fetchDetails([...new Set([...changes.detailKeys, ...unknownReadKeys])]);
      const removedKeys = [...new Set([...changes.removedKeys, ...goneKeys])].filter((key) => prs[key]);
      for (const key of readKeys) setOrDropLight(key, unreadableKeys.includes(key) ? previousLightByKey.get(key) : lightRead.byKey.get(key));
      prs = applyGithubPrDetails(prs, details, removedKeys);
      for (const node of nodes) lightByKey.set(comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }), node);
      lastRefreshedAt = now();
      recordSuccess();
      publishChanges(details, removedKeys, previousError);
    })).catch(recordReadFailure);
  }

  function requestRefresh(key: string): void {
    const reference = githubStorePrReference(key);
    if (!reference) return;
    const comparableKey = comparablePrKey(reference);
    if (!prs[comparableKey]) {
      membershipRevision += 1;
      lastLightPolledAt = null;
    }
    requestedRefreshKeys.add(comparableKey);
    refreshFlushTimer ??= setTimeoutFn(flushRequestedRefreshes, REFRESH_DEBOUNCE_MS);
  }

  async function requestRead<Value>(read: () => Promise<Value>, fallback: Value, hasCachedValue: () => boolean = () => false, mode: GithubStoreReadMode = 'wait', resources: readonly string[] = RATE_LIMIT_RESOURCES): Promise<GithubStoreRead<Value>> {
    try {
      return await readWhenAllowed(async () => {
        try {
          return await read();
        } catch (error: unknown) {
          recordReadFailure(error);
          return fallback;
        }
      }, hasCachedValue, mode, resources);
    } catch (error: unknown) {
      recordReadFailure(error);
      return { isRateLimited: false, value: fallback };
    }
  }

  function requestCached<Value>(cache: Map<string, Value>, key: string, read: () => Promise<Value | null>, mode: GithubStoreReadMode = 'wait'): Promise<GithubStoreRead<Value | null>> {
    return requestRead<Value | null>(async () => {
      if (cache.has(key)) return cache.get(key) ?? null;
      const value = await read();
      if (value === null) return null;
      const evictionKey = githubStoreCacheEvictionKey(cache, key);
      if (evictionKey !== null) cache.delete(evictionKey);
      cache.set(key, value);
      return value;
    }, null, () => cache.has(key), mode);
  }

  function requestViewer(mode: GithubStoreReadMode = 'wait') {
    return requestRead(async () => {
      if (viewerLogin !== null) return viewerLogin;
      viewerLogin = await github.viewer?.() ?? null;
      if (viewerLogin !== null) events.emit('watches-changed');
      return viewerLogin;
    }, null, () => viewerLogin !== null, mode, ['core']);
  }

  function requestViewerTeams(mode: GithubStoreReadMode = 'wait') {
    return requestRead(() => github.viewerTeams?.() ?? Promise.resolve(null), null, () => false, mode, ['core']);
  }

  function requestTeamProfile(org: string, slug: string, mode: GithubStoreReadMode = 'wait') {
    return requestRead(() => github.teamProfile?.(org, slug) ?? Promise.resolve(null), null, () => false, mode, ['graphql']);
  }

  function requestTeamMembers(org: string, slug: string, mode: GithubStoreReadMode = 'wait') {
    return requestRead(() => github.teamMembers?.(org, slug) ?? Promise.resolve(null), null, () => false, mode, ['core']);
  }

  function requestMergedPrs(repo: string, limit: number, mode: GithubStoreReadMode = 'wait'): Promise<GithubStoreRead<Awaited<ReturnType<PrGh['listMergedPrs']>>>> {
    const fallback = { ok: false as const, reason: 'gh graphql search failed' };
    return requestRead(() => github.listMergedPrs?.(repo, limit) ?? Promise.resolve(fallback), fallback, () => false, mode, ['graphql']);
  }

  function requestReviewCaseData(repo: string, numbers: readonly number[], mode: GithubStoreReadMode = 'wait'): Promise<GithubStoreRead<Awaited<ReturnType<PrGh['reviewCaseData']>>>> {
    return requestRead(() => github.reviewCaseData?.(repo, numbers) ?? Promise.resolve(new Map()), new Map(), () => false, mode, ['graphql']);
  }

  function requestCompareCommits(repo: string, base: string, head: string, mode: GithubStoreReadMode = 'wait') {
    return requestRead(() => github.compareCommits?.(repo, base, head) ?? Promise.resolve(null), null, () => false, mode, ['core']);
  }

  function requestPrView(repo: string, number: number, headSha: string, mode: GithubStoreReadMode = 'wait') {
    return requestCached(prViewsByHead, `${comparablePrKey({ repo, number })}@${headSha}`, async () => {
      const pr = await github.viewPr(repo, number);
      return pr?.headRefOid === headSha ? pr : null;
    }, mode);
  }

  function requestPrDiff(repo: string, number: number, headSha: string, mode: GithubStoreReadMode = 'wait') {
    return requestCached(diffsByHead, `${comparablePrKey({ repo, number })}@${headSha}`, async () => {
      if (await github.prHead(repo, number) !== headSha) return null;
      const diff = await github.prDiff(repo, number);
      if (await github.prHead(repo, number) !== headSha) return null;
      return diff;
    }, mode);
  }

  function requestTeamReviewCompare(repo: string, baseSha: string, headSha: string, mode: GithubStoreReadMode = 'wait'): Promise<GithubStoreRead<Awaited<ReturnType<PrGh['teamReviewCompare']>>>> {
    const key = `${repo.toLowerCase()}@${baseSha}...${headSha}`;
    return requestRead(async () => {
      const cached = teamReviewComparisonsByHeads.get(key);
      if (cached) {
        teamReviewComparisonsByHeads.delete(key);
        teamReviewComparisonsByHeads.set(key, cached);
        return cached;
      }
      if (!github.teamReviewCompare) return { ok: false as const, err: 'GitHub compare failed' };
      const comparison = await github.teamReviewCompare(repo, baseSha, headSha).catch((error: unknown) => ({ ok: false as const, err: errorMessage(error) }));
      if (!comparison.ok) return comparison;
      const evictionKey = githubStoreCacheEvictionKey(teamReviewComparisonsByHeads, key);
      if (evictionKey !== null) teamReviewComparisonsByHeads.delete(evictionKey);
      teamReviewComparisonsByHeads.set(key, comparison);
      return comparison;
    }, { ok: false, err: 'GitHub compare failed' }, () => teamReviewComparisonsByHeads.has(key), mode);
  }

  function requestTeamReviewThreads(prs: Parameters<PrGh['teamReviewThreads']>[0], mode: GithubStoreReadMode = 'wait'): Promise<GithubStoreRead<Awaited<ReturnType<PrGh['teamReviewThreads']>>>> {
    return requestRead(() => github.teamReviewThreads?.(prs) ?? Promise.resolve(new Map()), new Map(), () => false, mode);
  }

  return {
    events, registerWatch, unregisterWatch, setWatchedKeys, tick, requestRefresh, refreshWatches, getSnapshot, probeInputs, setCoveredProbes,
    requestViewer, requestViewerTeams, requestTeamProfile, requestTeamMembers, requestMergedPrs, requestReviewCaseData, requestCompareCommits,
    rateLimitWaitMs: (nowMs: number, resources: readonly string[]) => github.rateLimitWaitMs(nowMs, resources),
    requestPrView, requestPrDiff, requestTeamReviewCompare, requestTeamReviewThreads,
    requestPrHead: (repo: string, number: number, mode: GithubStoreReadMode = 'wait') => requestRead(() => github.prHead(repo, number), null, () => false, mode),
    requestIssueView: (repo: string, number: number, mode: GithubStoreReadMode = 'wait') => requestRead(() => github.viewIssue?.(repo, number) ?? Promise.resolve(null), null, () => false, mode),
  };
}
