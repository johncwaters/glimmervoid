import { comparablePrKey } from '#shared/contracts/github-prs.ts';
import type { GithubPr } from '#shared/contracts/github-prs.ts';
import type { LinkedPr, MyPr, MyPrLaneEntry, MyPrStage, MyPrsStatus } from '#shared/contracts/my-prs.ts';
import { myPrFromGithubPr, myPrMergeBlocker } from '#shared/contracts/my-pr-merge.ts';
import type { ReviewQueueAction, ReviewQueueGroupId, ReviewQueueItem, ReviewsSnapshot } from '#shared/contracts/reviews.ts';
import type { z } from 'zod';
import { githubRepoKey } from '#shared/git-text.ts';
import type { StateTone } from '../state-tone-core.ts';
import type { PrStatusIcon } from './pr-status-icon-core.ts';

interface MyPrSection { title: string; prs: MyPr[] }

const SECTION_TITLES_BY_URGENCY = ['Needs you', 'Waiting', 'Ready to merge', 'Drafts', 'Merged today'] as const;

type SectionTitle = typeof SECTION_TITLES_BY_URGENCY[number];

const SECTION_TITLES_IN_DISPLAY_ORDER: readonly SectionTitle[] = ['Ready to merge', 'Needs you', 'Waiting', 'Drafts', 'Merged today'];

const SECTION_BY_STAGE: Record<MyPrStage, SectionTitle> = {
  conflicts: 'Needs you', behind: 'Needs you', 'checks-failing': 'Needs you', 'changes-requested': 'Needs you', 'unresolved-threads': 'Needs you',
  'checks-pending': 'Waiting', 'needs-approval': 'Waiting', unknown: 'Waiting',
  ready: 'Ready to merge', draft: 'Drafts', merged: 'Merged today',
};

const STAGE_LABELS: Record<MyPrStage, string> = {
  merged: 'Merged', draft: 'Draft', conflicts: 'Merge conflicts', behind: 'Behind base',
  'checks-failing': 'Checks failing', 'changes-requested': 'Changes requested',
  'unresolved-threads': 'Unresolved threads', 'checks-pending': 'Checks running',
  'needs-approval': 'Needs approval', ready: 'Ready to merge', unknown: 'Status unknown',
};

const STAGE_TONES: Record<MyPrStage, StateTone> = {
  merged: 'muted', draft: 'muted', conflicts: 'danger', behind: 'warn', 'checks-failing': 'danger',
  'changes-requested': 'warn', 'unresolved-threads': 'warn', 'checks-pending': 'wait',
  'needs-approval': 'wait', ready: 'ok', unknown: 'muted',
};

const STAGE_ICONS: Record<MyPrStage, PrStatusIcon> = {
  merged: 'merged', draft: 'draft', conflicts: 'conflict', behind: 'behind', 'checks-failing': 'failed',
  'changes-requested': 'changes-requested', 'unresolved-threads': 'thread', 'checks-pending': 'running',
  'needs-approval': 'reviewer', ready: 'ready', unknown: 'unknown',
};

interface MyPrStackRow { pr: MyPr; parentKey: string | null; depth: number; stackSize: number; stackHeight: number }

type StackWalkRow = Omit<MyPrStackRow, 'stackSize' | 'stackHeight'>;

interface MyPrStack { root: MyPr; rows: MyPrStackRow[] }

function groupStackedMyPrs(prs: readonly MyPr[]): MyPrStack[] {
  const stackParentCandidates = prs.filter((pr) => pr.state === 'OPEN' && !pr.isCrossRepository);
  const prByHeadBranch = new Map(stackParentCandidates.map((pr) => [JSON.stringify([githubRepoKey(pr.repo), pr.headRefName]), pr]));
  const childrenByParentKey = new Map<string, MyPr[]>();
  const roots: MyPr[] = [];
  for (const pr of prs) {
    const parent = pr.state === 'OPEN' ? prByHeadBranch.get(JSON.stringify([githubRepoKey(pr.repo), pr.baseRefName])) : undefined;
    if (!parent || parent.key === pr.key) {
      roots.push(pr);
      continue;
    }
    const children = childrenByParentKey.get(parent.key) ?? [];
    children.push(pr);
    childrenByParentKey.set(parent.key, children);
  }
  const stacks: MyPrStack[] = [];
  const visitedKeys = new Set<string>();
  for (const root of [...roots, ...prs]) {
    if (visitedKeys.has(root.key)) continue;
    const rows: StackWalkRow[] = [];
    const pendingRows: StackWalkRow[] = [{ pr: root, parentKey: null, depth: 0 }];
    while (pendingRows.length > 0) {
      const row = pendingRows.pop();
      if (!row || visitedKeys.has(row.pr.key)) continue;
      visitedKeys.add(row.pr.key);
      rows.push(row);
      const children = childrenByParentKey.get(row.pr.key) ?? [];
      for (let index = children.length - 1; index >= 0; index -= 1) {
        pendingRows.push({ pr: children[index], parentKey: row.pr.key, depth: row.depth + 1 });
      }
    }
    const stackHeight = Math.max(...rows.map((row) => row.depth + 1));
    stacks.push({ root, rows: rows.map((row) => ({ ...row, stackSize: rows.length, stackHeight })) });
  }
  return stacks;
}

interface MyPrStackSection extends MyPrSection { rows: MyPrStackRow[] }

function mostUrgentSectionTitle(stack: MyPrStack): SectionTitle {
  const mostUrgentIndex = stack.rows.reduce((urgentIndex, { pr }) => Math.min(urgentIndex, SECTION_TITLES_BY_URGENCY.indexOf(SECTION_BY_STAGE[pr.stage])), SECTION_TITLES_BY_URGENCY.length - 1);
  return SECTION_TITLES_BY_URGENCY[mostUrgentIndex];
}

function sectionStackedMyPrs(prs: readonly MyPr[]): MyPrStackSection[] {
  const sectionsByTitle = new Map(SECTION_TITLES_BY_URGENCY.map((title): [SectionTitle, MyPrStackSection] => [title, { title, prs: [], rows: [] }]));
  for (const stack of groupStackedMyPrs(prs)) {
    const section = sectionsByTitle.get(mostUrgentSectionTitle(stack));
    if (!section) continue;
    for (const row of stack.rows) {
      section.rows.push(row);
      section.prs.push(row.pr);
    }
  }
  return SECTION_TITLES_IN_DISPLAY_ORDER.flatMap((title) => sectionsByTitle.get(title) ?? []);
}

export function stageLabel(stage: MyPrStage): string { return STAGE_LABELS[stage]; }

export function stageTone(stage: MyPrStage): StateTone { return STAGE_TONES[stage]; }

export function stageIcon(stage: MyPrStage): PrStatusIcon { return STAGE_ICONS[stage]; }

function isKeepMergeableFeatureEnabled(status: MyPrsStatus | null): boolean {
  return status?.isKeepMergeableEnabled !== false;
}

function hasFailedKeepMergeableRepair(pr: Pick<MyPr, 'keepMergeable' | 'isKeepMergeableFixInFlight' | 'keepMergeableAttempt'>, isFeatureEnabled: boolean): boolean {
  if (!isFeatureEnabled || !pr.keepMergeable || pr.isKeepMergeableFixInFlight) return false;
  const outcome = pr.keepMergeableAttempt?.outcome;
  return outcome !== undefined && outcome !== 'pushed' && outcome !== 'stopped';
}

export interface LiveSessionLinks { id: string; title: string; links: readonly Pick<LinkedPr, 'repo' | 'number'>[] }

export interface LinkedLiveSession { id: string; title: string }

export function joinMyPrs(entries: readonly MyPrLaneEntry[], findGithubPr: (key: string) => GithubPr | undefined): MyPr[] {
  return entries.flatMap((entry) => {
    const canonicalPr = findGithubPr(entry.key);
    if (!canonicalPr) return [];
    const repo = entry.key.slice(0, entry.key.lastIndexOf('#'));
    return [{ ...myPrFromGithubPr({ ...canonicalPr, repo }), ...entry }];
  });
}

export function liveSessionsByPrKey(sessions: Iterable<LiveSessionLinks>): Map<string, LinkedLiveSession[]> {
  const sessionsByPrKey = new Map<string, LinkedLiveSession[]>();
  for (const session of sessions) {
    for (const link of session.links) {
      const prKey = comparablePrKey(link);
      const linkedSessions = sessionsByPrKey.get(prKey) ?? [];
      if (linkedSessions.at(-1)?.id === session.id) continue;
      linkedSessions.push({ id: session.id, title: session.title });
      sessionsByPrKey.set(prKey, linkedSessions);
    }
  }
  return sessionsByPrKey;
}

export function newlyMergedPrs(previous: readonly MyPr[] | null, next: readonly MyPr[]): MyPr[] {
  if (!previous) return [];
  const openKeys = new Set(previous.filter((pr) => pr.state === 'OPEN').map((pr) => pr.key));
  return next.filter((pr) => pr.state === 'MERGED' && openKeys.has(pr.key));
}

const MAX_CELEBRATED_PR_LINES = 3;

export interface MergeCelebrationText { message: string; detailLines: string[] }

export function mergeCelebrationText(mergedPrs: readonly MyPr[]): MergeCelebrationText {
  if (mergedPrs.length === 1) return { message: `Merged ${mergedPrs[0].key}`, detailLines: [mergedPrs[0].title] };
  const listedPrLines = mergedPrs.slice(0, MAX_CELEBRATED_PR_LINES).map((mergedPr) => `${mergedPr.key} ${mergedPr.title}`);
  const unlistedCount = mergedPrs.length - listedPrLines.length;
  const detailLines = unlistedCount > 0 ? [...listedPrLines, `and ${unlistedCount} more`] : listedPrLines;
  return { message: `Merged ${mergedPrs.length} pull requests`, detailLines };
}

type QueueGroupId = z.infer<typeof ReviewQueueGroupId>;
type QueueAction = z.infer<typeof ReviewQueueAction>;
type QueueItem = z.infer<typeof ReviewQueueItem>;

interface MineQueueRow {
  group: QueueGroupId;
  attention: 'waiting' | 'finished' | 'failed' | null;
  action: QueueAction | null;
}

const MINE_QUEUE_ROW_BY_STAGE: Readonly<Record<MyPrStage, MineQueueRow>> = {
  conflicts: { group: 'turn', attention: 'waiting', action: 'update' },
  behind: { group: 'turn', attention: 'waiting', action: 'update' },
  'checks-failing': { group: 'turn', attention: 'waiting', action: 'update' },
  'changes-requested': { group: 'turn', attention: 'waiting', action: 'reply' },
  'unresolved-threads': { group: 'turn', attention: 'waiting', action: 'reply' },
  ready: { group: 'turn', attention: 'finished', action: 'merge' },
  'checks-pending': { group: 'waiting', attention: null, action: null },
  'needs-approval': { group: 'waiting', attention: null, action: null },
  unknown: { group: 'waiting', attention: null, action: null },
  draft: { group: 'parked', attention: null, action: null },
  merged: { group: 'merged', attention: null, action: null },
};

const QUEUE_GROUP_TITLES: Readonly<Record<QueueGroupId, string>> = {
  turn: 'Your turn',
  working: 'Agent working',
  queued: 'Queued',
  waiting: 'Waiting on others',
  merged: 'Merged',
  parked: 'Parked',
};

const QUEUE_GROUP_ORDER: readonly QueueGroupId[] = ['turn', 'working', 'queued', 'waiting', 'merged', 'parked'];

function areAllThreadsWithReviewers(pr: Pick<MyPr, 'threads' | 'unresolvedThreads'>, viewer: string | null): boolean {
  if (!viewer || pr.threads.length === 0 || pr.threads.length < pr.unresolvedThreads) return false;
  return pr.threads.every((thread) => thread.lastAuthor === viewer);
}

function mineQueueRow(pr: MyPr, sessionPrKeys: ReadonlySet<string>, isKeepMergeableEnabled: boolean, viewer: string | null): MineQueueRow {
  const isOpen = pr.state === 'OPEN';
  if (isOpen && hasFailedKeepMergeableRepair(pr, isKeepMergeableEnabled)) return { group: 'turn', attention: 'failed', action: 'fix' };
  if (isOpen && isKeepMergeableEnabled && pr.keepMergeable && pr.isKeepMergeableFixInFlight) return { group: 'working', attention: null, action: null };
  if (pr.stage === 'unresolved-threads' && pr.reviewDecision === 'REVIEW_REQUIRED' && areAllThreadsWithReviewers(pr, viewer)) {
    return { group: 'waiting', attention: null, action: null };
  }
  const row = MINE_QUEUE_ROW_BY_STAGE[pr.stage];
  if (row.group === 'turn' && pr.stage !== 'ready' && sessionPrKeys.has(comparablePrKey(pr))) {
    return { group: 'working', attention: null, action: null };
  }
  return row;
}

export function mineReviewsSnapshot(prs: readonly MyPr[], status: MyPrsStatus | null, sessionPrKeys: ReadonlySet<string>): ReviewsSnapshot {
  const isKeepMergeableEnabled = isKeepMergeableFeatureEnabled(status);
  const viewer = status?.viewer ?? null;
  const itemsByGroup = new Map<QueueGroupId, QueueItem[]>(QUEUE_GROUP_ORDER.map((id) => [id, []]));
  for (const stackRow of sectionStackedMyPrs(prs).flatMap((section) => section.rows)) {
    const row = mineQueueRow(stackRow.pr, sessionPrKeys, isKeepMergeableEnabled, viewer);
    itemsByGroup.get(row.group)?.push({
      source: 'mine',
      key: `mine:${stackRow.pr.key}`,
      prKey: comparablePrKey(stackRow.pr),
      pr: stackRow.pr,
      stackRow,
      mergeBlocker: myPrMergeBlocker(stackRow.pr),
      action: row.action,
      attention: row.attention,
    });
  }
  return {
    groups: QUEUE_GROUP_ORDER.map((id) => ({ id, title: QUEUE_GROUP_TITLES[id], items: itemsByGroup.get(id) ?? [] })),
  };
}
