import type { SessionDoc } from '#shared/contracts/session.ts';
import type { SessionDisplay } from '#shared/contracts/session-displays.ts';

interface DisplayItem {
  key: string;
  at: number;
  display?: SessionDisplay;
  doc?: SessionDoc;
}

const NUMBER_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function displayCellText(cell: string | number): string {
  return typeof cell === 'number' ? NUMBER_FORMAT.format(cell) : cell;
}

export function shareOfLargest(value: number, largestValue: number): number {
  if (largestValue <= 0) return 0;
  return value / largestValue;
}

export function displayItemsOf(displays: readonly SessionDisplay[], docs: readonly SessionDoc[]): DisplayItem[] {
  const displayItems = displays.map((display) => ({ key: `display:${display.id}`, at: display.postedAt, display }));
  const docItems = docs.map((doc) => ({ key: `doc:${doc.path}`, at: doc.surfacedAt, doc }));
  return [...displayItems, ...docItems].sort((first, second) => second.at - first.at);
}

export function newestItemAtOf(displays: readonly SessionDisplay[], docs: readonly SessionDoc[]): number | undefined {
  return displayItemsOf(displays, docs)[0]?.at;
}
