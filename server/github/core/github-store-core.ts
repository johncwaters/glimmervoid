import { CommitSha } from '../../../shared/contracts/team-review.ts';
import { comparablePrKey, GithubPrKey } from '../../../shared/contracts/github-prs.ts';
import type { GithubPr, GithubPrDetailNode, GithubPrLightSearchNode } from '../../../shared/contracts/github-prs.ts';
import type { MyPrThreadNode } from '../../../shared/contracts/my-prs.ts';
import { toMyPr } from './my-prs-core.ts';

export function isBotAuthor(author: { __typename?: string; login: string } | null | undefined): boolean {
  if (!author) return false;
  return author.__typename === 'Bot' || author.login.toLowerCase().endsWith('[bot]');
}

function isOrgMemberAssociation(authorAssociation: string | null | undefined): boolean | null {
  if (!authorAssociation) return null;
  return authorAssociation === 'MEMBER' || authorAssociation === 'OWNER';
}

function pullRequestReview(review: GithubPrDetailNode['latestReviews']['nodes'][number]): GithubPr['reviews'][number] {
  return { reviewer: review.author?.login ?? null, state: review.state, submittedAt: review.submittedAt, commit: CommitSha.safeParse(review.commit?.oid).data ?? null };
}

export function normalizeGithubPr(node: GithubPrDetailNode, behindBy: number | null = null, threadNodes: readonly MyPrThreadNode[] = []): GithubPr {
  const myPr = toMyPr(node, behindBy, threadNodes);
  return {
    key: comparablePrKey(myPr), id: node.id,
    repo: myPr.repo, number: myPr.number, title: myPr.title, url: myPr.url,
    author: node.author?.login ?? null, isAuthorBot: isBotAuthor(node.author), isAuthorOrgMember: isOrgMemberAssociation(node.authorAssociation), labels: node.labels.nodes.map((label) => label.name), commentCount: node.comments.totalCount,
    isDraft: myPr.isDraft, state: myPr.state,
    createdAt: myPr.createdAt, mergedAt: myPr.mergedAt, updatedAt: myPr.updatedAt,
    baseRefName: myPr.baseRefName, baseRefOid: myPr.baseRefOid, defaultBranch: node.baseRepository?.defaultBranchRef?.name ?? null,
    headRefName: myPr.headRefName, headRefOid: myPr.headRefOid,
    isCrossRepository: myPr.isCrossRepository, isInMergeQueue: myPr.isInMergeQueue,
    mergeMethod: myPr.mergeMethod, mergeable: myPr.mergeable, mergeStateStatus: myPr.mergeStateStatus,
    reviewDecision: node.reviewDecision, checks: myPr.checks, rollupState: node.commits.nodes.at(-1)?.commit.statusCheckRollup?.state ?? null,
    unresolvedThreads: myPr.unresolvedThreads, threads: myPr.threads, reviewItems: myPr.reviewItems, behindBy: myPr.behindBy,
    reviewRequests: myPr.reviewRequests, approvals: myPr.approvals,
    reviews: node.latestReviews.nodes.map(pullRequestReview),
    reviewHistory: (node.reviewHistory?.nodes ?? []).map(pullRequestReview),
    opinionatedWriterReviewStates: (node.writerOpinionatedReviews?.nodes ?? []).map((review) => review.state),
    ...(node.additions === undefined ? {} : { additions: node.additions }),
    ...(node.deletions === undefined ? {} : { deletions: node.deletions }),
  };
}

interface GithubPrChangeSet {
  lightByKey: Map<string, GithubPrLightSearchNode>;
  detailKeys: string[];
  removedKeys: string[];
}

function hasLightChanged(previous: GithubPrLightSearchNode, current: GithubPrLightSearchNode): boolean {
  return previous.updatedAt !== current.updatedAt
    || previous.headRefOid !== current.headRefOid
    || previous.state !== current.state
    || previous.reviewDecision !== current.reviewDecision
    || previous.mergeable !== current.mergeable
    || (previous.commits.nodes.at(-1)?.commit.statusCheckRollup?.state ?? null)
      !== (current.commits.nodes.at(-1)?.commit.statusCheckRollup?.state ?? null);
}

export function githubPrChangeSet(previousLightByKey: ReadonlyMap<string, GithubPrLightSearchNode>, lightNodes: readonly GithubPrLightSearchNode[]): GithubPrChangeSet {
  const lightByKey = new Map(lightNodes.map((node) => [comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }), node]));
  const detailKeys: string[] = [];
  const removedKeys: string[] = [];
  for (const [key, node] of lightByKey) {
    const previous = previousLightByKey.get(key);
    if (!previous || hasLightChanged(previous, node)) detailKeys.push(key);
  }
  for (const key of previousLightByKey.keys()) {
    if (!lightByKey.has(key)) removedKeys.push(key);
  }
  return { lightByKey, detailKeys, removedKeys };
}

export function applyGithubPrDetails(previousPrs: Readonly<Record<string, GithubPr>>, details: readonly GithubPr[], removedKeys: readonly string[]): Readonly<Record<string, GithubPr>> {
  if (details.length === 0 && removedKeys.length === 0) return previousPrs;
  const prs = { ...previousPrs };
  for (const key of removedKeys) delete prs[key];
  for (const pr of details) prs[pr.key] = pr;
  return prs;
}

export function notificationSubjectPrKey(subjectUrl: string): string | null {
  const subject = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/pulls\/([1-9][0-9]*)$/.exec(subjectUrl);
  if (!subject) return null;
  const parsedKey = GithubPrKey.safeParse(`${subject[1]}#${subject[2]}`.toLowerCase());
  return parsedKey.success ? parsedKey.data : null;
}

const GITHUB_STORE_CACHE_CAP = 128;

export const GITHUB_STORE_BEHIND_INTERVAL_MS = 900_000;

export function githubPrsWithChangedBehindCounts(prs: readonly GithubPr[], behindCountsByKey: ReadonlyMap<string, number | null>): GithubPr[] {
  return prs.flatMap((pr) => {
    const behindBy = behindCountsByKey.get(pr.key);
    if (behindBy === undefined || behindBy === pr.behindBy) return [];
    return [{ ...pr, behindBy }];
  });
}

export function githubStoreLightIntervalMs(isDashboardConnected: boolean): number {
  return isDashboardConnected ? 300_000 : 900_000;
}

export function isGithubStoreMembershipDue(lastPolledAt: number | null, nowMs: number, isDashboardConnected: boolean, intervalMs?: number): boolean {
  return isGithubStorePollDue(lastPolledAt, nowMs, intervalMs ?? (isDashboardConnected ? 900_000 : 1_800_000));
}

export function isGithubStorePollDue(lastPolledAt: number | null, nowMs: number, intervalMs: number): boolean {
  return lastPolledAt === null || nowMs - lastPolledAt >= intervalMs;
}

export function githubStoreFixedLightIntervalMsByKey(watches: Iterable<{ nodes: readonly GithubPrLightSearchNode[]; intervalMs?: number }>, watchedKeys: ReadonlySet<string>): ReadonlyMap<string, number> {
  const fixedIntervalMsByKey = new Map<string, number>();
  const defaultIntervalKeys = new Set<string>();
  for (const watch of watches) {
    for (const node of watch.nodes) {
      const key = comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number });
      if (watchedKeys.has(key)) continue;
      if (watch.intervalMs === undefined) {
        defaultIntervalKeys.add(key);
        continue;
      }
      fixedIntervalMsByKey.set(key, Math.min(fixedIntervalMsByKey.get(key) ?? Infinity, watch.intervalMs));
    }
  }
  for (const key of defaultIntervalKeys) fixedIntervalMsByKey.delete(key);
  return fixedIntervalMsByKey;
}

export function isGithubStoreFixedLightDue(key: string, fixedIntervalMsByKey: ReadonlyMap<string, number>, lastLightPolledAtByKey: ReadonlyMap<string, number>, nowMs: number): boolean {
  const fixedIntervalMs = fixedIntervalMsByKey.get(key);
  return fixedIntervalMs !== undefined && isGithubStorePollDue(lastLightPolledAtByKey.get(key) ?? null, nowMs, fixedIntervalMs);
}

export function githubStoreWatchUnion(watches: Iterable<{ nodes: readonly GithubPrLightSearchNode[]; needsDetail: boolean }>, watchedKeys: ReadonlySet<string>, previousLightByKey: ReadonlyMap<string, GithubPrLightSearchNode>) {
  const lightByKey = new Map<string, GithubPrLightSearchNode>();
  const detailKeys = new Set(watchedKeys);
  for (const watch of watches) {
    for (const node of watch.nodes) {
      const key = comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number });
      lightByKey.set(key, node);
      if (watch.needsDetail) detailKeys.add(key);
    }
  }
  for (const key of watchedKeys) {
    if (lightByKey.has(key)) continue;
    const previous = previousLightByKey.get(key);
    if (previous) lightByKey.set(key, previous);
  }
  return { lightByKey, detailKeys };
}

export function githubStoreWatchesWithGroupMates(watches: Iterable<{ name: string; group?: string }>, names: Iterable<string>): Set<string> {
  const allWatches = [...watches];
  const namedWatchNames = new Set(names);
  const namedGroups = new Set(allWatches.flatMap((watch) => namedWatchNames.has(watch.name) && watch.group !== undefined ? [watch.group] : []));
  for (const watch of allWatches) {
    if (watch.group !== undefined && namedGroups.has(watch.group)) namedWatchNames.add(watch.name);
  }
  return namedWatchNames;
}

export function githubStoreWatchNodes(previousNodes: readonly GithubPrLightSearchNode[], returnedNodes: readonly GithubPrLightSearchNode[], isComplete: boolean): readonly GithubPrLightSearchNode[] {
  if (isComplete) return returnedNodes;
  const nodesByKey = new Map([...previousNodes, ...returnedNodes].map((node) => [comparablePrKey({ repo: node.repository.nameWithOwner, number: node.number }), node]));
  return [...nodesByKey.values()];
}

export function githubStorePrReference(key: string): { repo: string; number: number } | null {
  const parsedKey = GithubPrKey.safeParse(key.toLowerCase());
  if (!parsedKey.success) return null;
  const separatorIndex = parsedKey.data.lastIndexOf('#');
  return { repo: parsedKey.data.slice(0, separatorIndex), number: Number(parsedKey.data.slice(separatorIndex + 1)) };
}

export function githubStoreCacheEvictionKey(cache: ReadonlyMap<string, unknown>, key: string): string | null {
  if (cache.has(key) || cache.size < GITHUB_STORE_CACHE_CAP) return null;
  return cache.keys().next().value ?? null;
}
