import type { SessionDoc } from '#shared/contracts/session.ts';
import type { DisplayTone, SessionDisplay } from '#shared/contracts/session-displays.ts';

type DisplayPaneItem =
  | { kind: 'display'; key: string; at: number; display: SessionDisplay }
  | { kind: 'doc'; key: string; at: number; doc: SessionDoc };


const NUMBER_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const DEFAULT_PROGRESS_MAX = 100;
export const LINE_CHART_WIDTH = 100;
export const LINE_CHART_HEIGHT = 40;

const TAG_TONE_BY_DISPLAY_TONE = { good: 'accent', warn: 'warning', bad: 'failed', neutral: 'neutral' } as const satisfies Record<DisplayTone, string>;

export function displayCellText(cell: string | number): string {
  return typeof cell === 'number' ? NUMBER_FORMAT.format(cell) : cell;
}

export function shareOfLargest(value: number, largestValue: number): number {
  if (largestValue <= 0) return 0;
  return value / largestValue;
}

export function progressShare(value: number, max: number | undefined): number {
  return shareOfLargest(Math.min(value, max ?? DEFAULT_PROGRESS_MAX), max ?? DEFAULT_PROGRESS_MAX);
}

export function progressText(value: number, max: number | undefined): string {
  if (max === undefined) return `${displayCellText(value)}%`;
  return `${displayCellText(value)} of ${displayCellText(max)}`;
}

export function tagToneOf(tone: DisplayTone | undefined): (typeof TAG_TONE_BY_DISPLAY_TONE)[DisplayTone] {
  return TAG_TONE_BY_DISPLAY_TONE[tone ?? 'neutral'];
}

export function linePointsOf(values: readonly number[]): string {
  const lowest = Math.min(...values);
  const span = Math.max(...values) - lowest;
  const stepWidth = LINE_CHART_WIDTH / Math.max(values.length - 1, 1);
  return values.map((value, index) => {
    const heightShare = span === 0 ? 0.5 : (value - lowest) / span;
    return `${(index * stepWidth).toFixed(2)},${(LINE_CHART_HEIGHT - heightShare * LINE_CHART_HEIGHT).toFixed(2)}`;
  }).join(' ');
}

export function paneItemOf(display: SessionDisplay | null, docs: readonly SessionDoc[]): DisplayPaneItem | null {
  const newestDoc = docs.reduce<SessionDoc | null>((newest, doc) => (newest === null || doc.surfacedAt > newest.surfacedAt ? doc : newest), null);
  const displayItem: DisplayPaneItem | null = display === null ? null : { kind: 'display', key: `display:${display.postedAt}`, at: display.postedAt, display };
  const docItem: DisplayPaneItem | null = newestDoc === null ? null : { kind: 'doc', key: `doc:${newestDoc.path}:${newestDoc.surfacedAt}`, at: newestDoc.surfacedAt, doc: newestDoc };
  if (displayItem === null) return docItem;
  if (docItem === null) return displayItem;
  return docItem.at > displayItem.at ? docItem : displayItem;
}

export function displayOfItem(item: DisplayPaneItem): SessionDisplay | undefined {
  return item.kind === 'display' ? item.display : undefined;
}

export function docOfItem(item: DisplayPaneItem): SessionDoc | undefined {
  return item.kind === 'doc' ? item.doc : undefined;
}

export function newestItemAtOf(display: SessionDisplay | null, docs: readonly SessionDoc[]): number | undefined {
  return paneItemOf(display, docs)?.at;
}
