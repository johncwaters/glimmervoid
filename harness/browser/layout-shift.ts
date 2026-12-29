import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

const ARRIVAL_TIMEOUT_MS = 20_000;

interface LayoutShiftSource {
  node: Node | null;
  previousRect: DOMRectReadOnly;
  currentRect: DOMRectReadOnly;
}

interface LayoutShiftEntry extends PerformanceEntry {
  sources: readonly LayoutShiftSource[];
}

interface LayoutShiftRecord {
  clear(): void;
  moves(): string[];
}

declare global {
  interface Window {
    harnessLayoutShifts: LayoutShiftRecord;
  }
}

interface HeldChange {
  act: () => Promise<void>;
  release: () => void | Promise<void>;
  selector: string;
  text: string;
}

export function recordLayoutShifts(): void {
  let entries: LayoutShiftEntry[] = [];
  const keep = (list: PerformanceEntryList): void => { entries.push(...(list as LayoutShiftEntry[])); };
  const observer = new PerformanceObserver((list) => keep(list.getEntries()));
  observer.observe({ type: 'layout-shift' });
  const describeRect = (rect: DOMRectReadOnly): string => `${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}x${Math.round(rect.height)}`;
  const describeNode = (node: Node | null): string => {
    const element = node instanceof Element ? node : node?.parentElement;
    if (!element) return 'a removed element';
    return `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}${[...element.classList].map((name) => `.${name}`).join('')}`;
  };
  const record: LayoutShiftRecord = {
    clear() {
      observer.takeRecords();
      entries = [];
    },
    moves() {
      keep(observer.takeRecords());
      return entries.flatMap((entry) => entry.sources.length === 0
        ? ['an unnamed element']
        : entry.sources.map((source) => `${describeNode(source.node)} ${describeRect(source.previousRect)} to ${describeRect(source.currentRect)}`));
    },
  };
  window.harnessLayoutShifts = record;
}

async function waitTwoFrames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
}

export async function expectNoLateShift(page: Page, name: string, { act, release, selector, text }: HeldChange): Promise<void> {
  const change = page.locator(selector, { hasText: text });
  await act();
  await waitTwoFrames(page);
  assert.equal(await change.count(), 0, `${name}: the change is already there before the reply is let go`);
  await page.evaluate(() => window.harnessLayoutShifts.clear());
  await release();
  await change.waitFor({ timeout: ARRIVAL_TIMEOUT_MS });
  await waitTwoFrames(page);
  const moves = await page.evaluate(() => window.harnessLayoutShifts.moves());
  assert.deepEqual(moves, [], `${name}: something moved by itself`);
}
