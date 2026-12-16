import type { LinkedPr, MyPr, MyPrsStatus } from '#shared/contracts/my-prs.ts';
import { queueMergeCelebration } from '../merge-celebration.ts';
import { sessionName, sessionUIs } from '../session-card/card-registry.ts';
import { myPrsStatusSnapshot, watchMyPrsCollection } from '../state/collections/my-prs.ts';
import { prFlowReviewItemsByPr, watchPrFlowsCollection } from '../state/collections/pr-flows.ts';
import { githubPrByKey, watchGithubPrs } from './github-prs-store.ts';
import { joinMyPrs, liveSessionsByPrKey, mergeCelebrationText, newlyMergedPrs } from './github-store-core.ts';
import type { LinkedLiveSession, LiveSessionLinks } from './github-store-core.ts';

let previousJoinedPrs: MyPr[] | null = null;
const celebratedMergeKeys = new Set<string>();
let sessionLinksById: ReadonlyMap<string, readonly LinkedPr[]> = new Map();
let isRefreshQueued = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function liveSessionLinks(): LiveSessionLinks[] {
  return [...sessionLinksById].flatMap(([id, links]) => {
    const ui = sessionUIs.get(id);
    if (!ui || links.length === 0) return [];
    return [{ id, title: sessionName(ui) || id, links }];
  });
}

function celebrateMergedPrs(mergedPrs: readonly MyPr[]): void {
  const uncelebratedPrs = mergedPrs.filter((pr) => !celebratedMergeKeys.has(pr.key));
  if (uncelebratedPrs.length === 0) return;
  for (const pr of uncelebratedPrs) celebratedMergeKeys.add(pr.key);
  queueMergeCelebration(mergeCelebrationText(uncelebratedPrs));
}

function celebrateNewlyMergedAndNotify(): void {
  const prs = joinMyPrs(myPrsStatusSnapshot()?.prs ?? [], githubPrByKey);
  const mergedSinceLastRefresh = newlyMergedPrs(previousJoinedPrs, prs);
  previousJoinedPrs = prs;
  celebrateMergedPrs(mergedSinceLastRefresh);
  notify();
}

function queueRefresh(): void {
  if (isRefreshQueued) return;
  isRefreshQueued = true;
  queueMicrotask(() => {
    isRefreshQueued = false;
    celebrateNewlyMergedAndNotify();
  });
}

export function watchMyPrs(listener: () => void): void {
  listeners.add(listener);
}

export function myPrsSnapshot(): { prs: MyPr[]; status: MyPrsStatus | null; sessionsByPrKey: Map<string, LinkedLiveSession[]> } {
  const status = myPrsStatusSnapshot();
  const reviewItemsByPr = prFlowReviewItemsByPr();
  const prs = joinMyPrs(status?.prs ?? [], githubPrByKey).map((pr) => ({ ...pr, reviewItems: [...(reviewItemsByPr[pr.key] ?? pr.reviewItems)] }));
  return { prs, status, sessionsByPrKey: liveSessionsByPrKey(liveSessionLinks()) };
}

export function setMyPrsSessionLinks(linksBySessionId: ReadonlyMap<string, readonly LinkedPr[]>): void {
  sessionLinksById = linksBySessionId;
  queueRefresh();
}

watchGithubPrs(queueRefresh);
watchMyPrsCollection(celebrateNewlyMergedAndNotify);
watchPrFlowsCollection(notify);
