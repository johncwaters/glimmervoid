import { z } from 'zod';

import { SessionDisplay } from '../../../shared/contracts/session-displays.ts';
import type { DisplayViewMove, SessionDisplayState } from '../../../shared/contracts/session-displays.ts';

const DISPLAY_VIEWS_KEPT_MAX = 10;

const PageFiles = z.strictObject({ sourcePath: z.string(), filePaths: z.array(z.string()) });
const KeptView = z.strictObject({ display: SessionDisplay, pageFilesByElementId: z.record(z.string(), PageFiles) });
const OperatorMark = z.object({ elementId: z.string(), itemId: z.string(), label: z.string(), isChecked: z.boolean() });
const StoredKeptViews = z.object({
  views: z.array(z.unknown()).describe('Newest first'),
  shownIndex: z.number().int().nonnegative(),
  isCleared: z.boolean(),
  closedAt: z.number().finite().nullable(),
  operatorMarks: z.array(z.unknown()).default([]).describe('Newest first'),
});

type PageFiles = z.infer<typeof PageFiles>;
type OperatorMark = z.infer<typeof OperatorMark>;
type KeptView = z.infer<typeof KeptView>;
type KeptViews = Omit<z.infer<typeof StoredKeptViews>, 'views' | 'operatorMarks'> & { views: KeptView[]; operatorMarks: OperatorMark[] };

const NO_KEPT_VIEWS: KeptViews = { views: [], shownIndex: 0, isCleared: false, closedAt: null, operatorMarks: [] };

function readKeptViews(raw: unknown): { kept: KeptViews; droppedCount: number } | null {
  const stored = StoredKeptViews.safeParse(raw);
  if (!stored.success) return null;
  const readableViews = stored.data.views.map((view) => KeptView.safeParse(view).data ?? null);
  const views = readableViews.filter((view) => view !== null).slice(0, DISPLAY_VIEWS_KEPT_MAX);
  const newerCount = readableViews.slice(0, stored.data.shownIndex).filter((view) => view !== null).length;
  const operatorMarks = stored.data.operatorMarks.flatMap((mark) => OperatorMark.safeParse(mark).data ?? []);
  return { kept: { ...stored.data, views, operatorMarks, shownIndex: Math.max(Math.min(newerCount, views.length - 1), 0) }, droppedCount: readableViews.length - views.length };
}

function stateOfKept(kept: KeptViews): SessionDisplayState {
  const shownCount = kept.isCleared || kept.views.length === 0 ? 0 : 1;
  return {
    display: kept.isCleared ? null : (kept.views[kept.shownIndex]?.display ?? null),
    closedAt: kept.closedAt,
    olderCount: kept.views.length - kept.shownIndex - shownCount,
    newerCount: kept.shownIndex,
  };
}

function viewIndexAfter(kept: KeptViews, move: DisplayViewMove): number {
  switch (move) {
    case 'last': return kept.shownIndex;
    case 'older': return kept.shownIndex + 1;
    case 'newer': return kept.shownIndex - 1;
    case 'newest': return 0;
  }
}

function shownViewOf(kept: KeptViews): KeptView | null {
  const { display, closedAt } = stateOfKept(kept);
  if (display === null || display.postedAt <= (closedAt ?? 0)) return null;
  return kept.views[kept.shownIndex] ?? null;
}

function followedPageFilesOf(kept: KeptViews): Readonly<Record<string, PageFiles>> {
  return kept.shownIndex === 0 ? (shownViewOf(kept)?.pageFilesByElementId ?? {}) : {};
}

function withNewView(kept: KeptViews, view: KeptView): KeptViews {
  return { ...kept, views: [view, ...kept.views].slice(0, DISPLAY_VIEWS_KEPT_MAX), shownIndex: 0, isCleared: false };
}

function withReplacedView(kept: KeptViews, viewIndex: number, view: KeptView): KeptViews {
  return { ...kept, views: kept.views.map((earlierView, index) => (index === viewIndex ? view : earlierView)) };
}

function withShownIndex(kept: KeptViews, shownIndex: number, now: number): KeptViews | null {
  const view = kept.views[shownIndex];
  if (view === undefined) return null;
  const lastPostedAt = kept.views[kept.shownIndex]?.display.postedAt ?? 0;
  const postedAt = Math.max(now, lastPostedAt + 1, (kept.closedAt ?? 0) + 1);
  return { ...withReplacedView(kept, shownIndex, { ...view, display: { ...view.display, postedAt } }), shownIndex, isCleared: false };
}

export { NO_KEPT_VIEWS, followedPageFilesOf, readKeptViews, shownViewOf, stateOfKept, viewIndexAfter, withNewView, withReplacedView, withShownIndex };
export type { KeptViews, OperatorMark, PageFiles };
