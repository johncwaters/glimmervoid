import assert from 'node:assert/strict';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { ingest } from './attention.ts';
import { showView } from './show-view.ts';

const CARD = '#view-usage .usage-limit-card';
const STRIP_NODE = `${CARD} .usage-strip-grid, ${CARD} .usage-strip-axis`;
const ARRIVAL_TIMEOUT_MS = 10_000;
const HOUR_MS = 60 * 60 * 1000;
const PUSH_COUNT = 12;

interface LimitReading {
  vendor: 'claude' | 'codex';
  accountId: string | null;
  fiveHourPct: number;
  sevenDayPct: number;
}

function limitFrames({ vendor, accountId, fiveHourPct, sevenDayPct }: LimitReading, now: number): Record<string, unknown>[] {
  const windows = {
    ts: now,
    fiveHour: { pct: fiveHourPct, resetsAtMs: now + 3 * HOUR_MS },
    sevenDay: { pct: sevenDayPct, resetsAtMs: now + 4 * 24 * HOUR_MS },
    source: vendor === 'claude' ? 'statusline' : 'rollout',
    vendor,
  };
  return [{ type: 'plan-limits', ...windows }, { type: 'account-plan-limits', ...windows, accountId }];
}

function readCardNames(page: Page): Promise<string[]> {
  return page.locator(`${CARD} .usage-limit-agent`).allInnerTexts();
}

function markStripNodes(page: Page): Promise<number> {
  return page.evaluate((selector) => {
    const nodes = [...document.querySelectorAll(selector)];
    for (const node of nodes) node.setAttribute('data-harness-mark', '');
    return nodes.length;
  }, STRIP_NODE);
}

function countMarkedStripNodes(page: Page): Promise<number> {
  return page.evaluate((selector) => [...document.querySelectorAll(selector)].filter((node) => node.hasAttribute('data-harness-mark')).length, STRIP_NODE);
}

export async function verifyUsageLimitsSteady(page: Page, captureDirectory: string, capturePrefix: string): Promise<string> {
  await showView(page, 'usage');
  const now = Date.now();
  await ingest(page, [
    ...limitFrames({ vendor: 'claude', accountId: null, fiveHourPct: 10, sevenDayPct: 20 }, now),
    ...limitFrames({ vendor: 'codex', accountId: null, fiveHourPct: 5, sevenDayPct: 8 }, now),
  ]);
  await page.locator(CARD).nth(1).waitFor({ timeout: ARRIVAL_TIMEOUT_MS });
  const namesBefore = await readCardNames(page);
  const markedCount = await markStripNodes(page);
  assert.ok(markedCount > 0, 'the limit cards draw their charts');
  await page.evaluate(() => window.harnessLayoutShifts.clear());
  for (let pushIndex = 0; pushIndex < PUSH_COUNT; pushIndex += 1) {
    await ingest(page, [
      { type: 'session-meter', id: `harness-meter-${pushIndex % 3}`, ts: Date.now() },
      ...limitFrames({ vendor: 'codex', accountId: null, fiveHourPct: 5 + pushIndex * 4, sevenDayPct: 8 + pushIndex * 4 }, now + pushIndex),
    ]);
  }
  await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
  await page.screenshot({ path: path.join(captureDirectory, `${capturePrefix}--usage-limits.png`) });
  assert.equal(await countMarkedStripNodes(page), markedCount, 'live pushes update the charts in place instead of redrawing them');
  const lastFiveHourPct = 5 + (PUSH_COUNT - 1) * 4;
  assert.equal(await page.locator(`${CARD} .usage-counter[aria-label="5 hour ${lastFiveHourPct}% used"]`).count(), 1, 'the last pushed reading is the one shown');
  assert.deepEqual(await readCardNames(page), namesBefore, 'cards keep their order when one agent overtakes another');
  assert.deepEqual(await page.evaluate(() => window.harnessLayoutShifts.moves()), [], 'live pushes move nothing on the Usage tab');
  return `${markedCount} chart nodes kept through ${PUSH_COUNT} pushes; order ${namesBefore.join(' / ')}`;
}
