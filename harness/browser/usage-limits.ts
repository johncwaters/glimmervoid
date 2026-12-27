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
const CLOCK_ADVANCE_TIMEOUT_MS = 30_000;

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

async function verifyCountersRestOnWholeDigits(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelectorAll('#view-usage .usage-counter-wheel').length > 0
    && [...document.querySelectorAll('#view-usage .usage-counter-wheel')].every((wheel) => wheel.getAnimations().length === 0));
  const misplacedCounters = await page.evaluate(() => [...document.querySelectorAll('#view-usage .usage-limit-card .usage-counter')].filter((counter) => {
    const shownDigits = [...counter.querySelectorAll('.usage-counter-cell')].map((cell) => {
      const cellBox = cell.getBoundingClientRect();
      const middleY = cellBox.top + cellBox.height / 2;
      const atRest = [...cell.querySelectorAll('.usage-counter-wheel > span')].find((digit) => {
        const digitBox = digit.getBoundingClientRect();
        return Math.abs(digitBox.top + digitBox.height / 2 - middleY) < 2;
      });
      return atRest?.textContent ?? '?';
    }).join('');
    const spokenPercent = /(\d+)% used/.exec(counter.getAttribute('aria-label') ?? '')?.[1];
    return spokenPercent !== undefined && Number(shownDigits) !== Number(spokenPercent);
  }).map((counter) => counter.getAttribute('aria-label')));
  assert.deepEqual(misplacedCounters, [], 'every counter shows the whole digits it speaks');
}

async function verifyWeeklyOnlyCard(page: Page): Promise<void> {
  const now = Date.now();
  const weekly = { pct: 30, resetsAtMs: now + (4 * 24 + 2) * HOUR_MS, history: [[now - 48 * HOUR_MS, 4], [now - 24 * HOUR_MS, 22], [now, 30]] };
  await ingest(page, [{ type: 'account-plan-limits', ts: now, vendor: 'claude', accountId: null, source: 'statusline', fiveHour: null, sevenDay: weekly }]);
  const card = page.locator(CARD).filter({ hasText: 'Claude Code' });
  await card.locator('.usage-counter[aria-label="Weekly 30% used"]').waitFor({ timeout: ARRIVAL_TIMEOUT_MS });
  assert.equal(await card.locator('.usage-limit-window').count(), 1, 'a window the agent does not report takes no space');
  const inkPath = await card.locator('.usage-strip-ink').getAttribute('d');
  assert.equal(inkPath?.match(/[ML]/g)?.length, 5, 'the chart runs from the window start through each recorded reading to now');
}

async function verifyNowLineSitsInToday(page: Page): Promise<void> {
  const { todayName, dayAtNowLine } = await page.evaluate((cardSelector) => {
    const strip = document.querySelector(`${cardSelector} .usage-strip`);
    const nowX = Number(strip?.querySelector('.usage-strip-carriage')?.getAttribute('x1'));
    const startedDays = [...strip?.querySelectorAll('.usage-strip-day') ?? []].filter((dayName) => Number(dayName.getAttribute('x')) - 4 <= nowX);
    return { todayName: new Date().toLocaleDateString('en-US', { weekday: 'short' }), dayAtNowLine: startedDays.at(-1)?.textContent };
  }, CARD);
  assert.equal(dayAtNowLine, todayName, 'the now line falls in the day it is');
}

async function verifyChartTextKeepsItsSize(page: Page): Promise<void> {
  const expectedPx = await page.locator('#view-usage .usage-limit-source').first().evaluate((sourceText) => Number.parseFloat(getComputedStyle(sourceText).fontSize));
  const shownSizesPx = await page.evaluate((cardSelector) => [...document.querySelectorAll<SVGTextElement>(`${cardSelector} .usage-strip-axis`)]
    .map((label) => Number.parseFloat(getComputedStyle(label).fontSize) * (label.getScreenCTM()?.a ?? 0)), CARD);
  assert.ok(shownSizesPx.length > 0 && shownSizesPx.every((sizePx) => Math.abs(sizePx - expectedPx) < 0.5), `chart text shows at ${expectedPx}px, not ${shownSizesPx.join(', ')}`);
}

async function verifyAccountsWithoutReadings(page: Page): Promise<void> {
  const accountOf = (accountId: string | null, label: string, state: 'signed-in' | 'signed-out', isPending = false) => ({
    accountId, agent: 'claude-code', label, plan: null, detail: null, login: { state, reason: null, verificationUrl: null, userCode: null, needsPastedCode: false }, usedBy: [], isPending, isDefault: accountId === null, lanes: [],
  });
  await ingest(page, [{ type: 'agent-accounts', accounts: [
    accountOf(null, 'Laptop login', 'signed-in'),
    accountOf('second', 'Second plan', 'signed-in'),
    accountOf('third', 'Third plan', 'signed-out'),
    accountOf('fourth', 'Half added', 'signed-in', true),
  ] }]);
  const claudeCards = page.locator(CARD).filter({ hasText: 'Claude Code' });
  await claudeCards.filter({ hasText: 'Second plan' }).waitFor({ timeout: ARRIVAL_TIMEOUT_MS });
  assert.deepEqual(await claudeCards.locator('.usage-limit-account').allInnerTexts(), ['Laptop login', 'Second plan', 'Third plan'], 'every added account has a card under its Settings name');
  assert.equal(await claudeCards.filter({ hasText: 'Second plan' }).locator('.usage-limit-source').innerText(), 'No reading yet');
  assert.equal(await claudeCards.filter({ hasText: 'Third plan' }).locator('.usage-limit-source').innerText(), 'Not signed in');
}

async function verifyNowLineAdvances(page: Page): Promise<void> {
  const nowLine = page.locator(`${CARD} .usage-strip-carriage`).first();
  const startX = await nowLine.getAttribute('x1');
  await page.waitForFunction(({ selector, before }) => document.querySelector(selector)?.getAttribute('x1') !== before, { selector: `${CARD} .usage-strip-carriage`, before: startX }, { timeout: CLOCK_ADVANCE_TIMEOUT_MS });
  assert.ok(Number(await nowLine.getAttribute('x1')) > Number(startX), 'the now line moves on with no new reading');
}

export async function verifyUsageLimitsSteady(page: Page, captureDirectory: string, capturePrefix: string): Promise<string> {
  await showView(page, 'usage');
  const now = Date.now();
  await ingest(page, [
    ...limitFrames({ vendor: 'claude', accountId: null, fiveHourPct: 10, sevenDayPct: 20 }, now),
    ...limitFrames({ vendor: 'codex', accountId: null, fiveHourPct: 5, sevenDayPct: 8 }, now),
  ]);
  await page.locator(`${CARD}:has(.usage-limit-window)`).nth(1).waitFor({ timeout: ARRIVAL_TIMEOUT_MS });
  await page.locator('#view-usage .ui-page-header-meta').filter({ hasText: /^Transcripts scanned / }).waitFor({ timeout: ARRIVAL_TIMEOUT_MS });
  assert.equal(
    await page.locator('#view-usage .usage-section .ui-section-heading-hint').first().innerText(),
    'updated when an agent runs a turn',
    'the Limits heading explains that limit cards refresh on agent turns',
  );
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
  await verifyCountersRestOnWholeDigits(page);
  await verifyWeeklyOnlyCard(page);
  await verifyNowLineSitsInToday(page);
  await verifyChartTextKeepsItsSize(page);
  await verifyNowLineAdvances(page);
  await verifyAccountsWithoutReadings(page);
  return `${markedCount} chart nodes kept through ${PUSH_COUNT} pushes; order ${namesBefore.join(' / ')}`;
}
