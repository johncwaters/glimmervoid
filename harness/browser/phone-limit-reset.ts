import assert from 'node:assert/strict';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { ingest } from './attention.ts';

const BAR = '.phone-screen[data-screen="terminal"] .phone-terminal-bar';
const LABEL = `${BAR} .phone-terminal-label`;
const CARD_SLOT = '.phone-screen[data-screen="terminal"] .phone-card-slot';
const REPAINT_TIMEOUT_MS = 10_000;
const RESET_HOUR = 15;
const EXPECTED_LABEL = 'Limit until 15:00';

interface BarReading {
  barHeight: number;
  cardSlotTop: number;
  labelText: string;
  isLabelShown: boolean;
}

function readBar(page: Page): Promise<BarReading> {
  return page.evaluate(({ barSelector, labelSelector, cardSlotSelector }) => {
    const bar = document.querySelector<HTMLElement>(barSelector);
    const label = document.querySelector<HTMLElement>(labelSelector);
    const cardSlot = document.querySelector<HTMLElement>(cardSlotSelector);
    if (!bar || !label || !cardSlot) throw new Error('the phone terminal bar is not built');
    return {
      barHeight: Math.round(bar.getBoundingClientRect().height),
      cardSlotTop: Math.round(cardSlot.getBoundingClientRect().top),
      labelText: label.textContent?.trim() ?? '',
      isLabelShown: label.checkVisibility(),
    };
  }, { barSelector: BAR, labelSelector: LABEL, cardSlotSelector: CARD_SLOT });
}

function resetTimeToday(page: Page): Promise<number> {
  return page.evaluate((hour) => {
    const reset = new Date();
    reset.setHours(hour, 0, 0, 0);
    return reset.getTime();
  }, RESET_HOUR);
}

function limitFrame(sessionId: string, usageLimit: { resetsAtMs: number; window: string } | null): Record<string, unknown> {
  return { type: 'session-status', id: sessionId, session: sessionId, timestamp: Date.now(), pendingPromptKind: usageLimit === null ? null : 'rate-limit', usageLimit };
}

export async function verifyPhoneLimitReset(page: Page, sessionId: string, captureDirectory: string, capturePrefix: string): Promise<string> {
  await page.locator(BAR).waitFor({ state: 'visible', timeout: REPAINT_TIMEOUT_MS });
  const beforeLimit = await readBar(page);
  await ingest(page, [limitFrame(sessionId, { resetsAtMs: await resetTimeToday(page), window: 'five-hour' })]);
  await page.locator(`${BAR}[data-prompt="rate-limit"]`).waitFor({ timeout: REPAINT_TIMEOUT_MS });
  await page.screenshot({ path: path.join(captureDirectory, `${capturePrefix}--limit-reset.png`) });
  const atLimit = await readBar(page);
  assert.equal(atLimit.labelText, EXPECTED_LABEL, 'the phone bar names when the usage limit resets');
  assert.ok(atLimit.isLabelShown, 'the reset label is visible on the phone bar');
  assert.equal(atLimit.barHeight, beforeLimit.barHeight, 'the reset label leaves the bar height unchanged');
  assert.equal(atLimit.cardSlotTop, beforeLimit.cardSlotTop, 'the reset label leaves the terminal where it was');
  await ingest(page, [limitFrame(sessionId, null)]);
  await page.locator(`${BAR}:not([data-prompt="rate-limit"])`).waitFor({ timeout: REPAINT_TIMEOUT_MS });
  const afterLimit = await readBar(page);
  assert.equal(afterLimit.isLabelShown, false, 'the reset label goes away when the limit clears');
  assert.equal(afterLimit.barHeight, beforeLimit.barHeight, 'the bar keeps its height after the limit clears');
  return `${atLimit.labelText}; bar ${atLimit.barHeight}px; terminal top ${atLimit.cardSlotTop}px both before and at the limit`;
}
