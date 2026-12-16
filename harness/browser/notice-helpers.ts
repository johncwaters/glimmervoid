import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const NOTICE_TIMEOUT_MS = 10_000;
export const TIP_NOTICE = '#star-notice';
const STAR_CLAIM_KEY = 'glimmervoid-notify-claim-star-hint-card';

declare global {
  interface Window { harnessTipSeenCount?: number; harnessStarClaimCounterInstalled?: boolean }
}

async function nextFrames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
}

export async function steadyBoxesOf(page: Page, selectors: readonly string[]): Promise<Record<string, Box | null>> {
  await nextFrames(page);
  return page.evaluate((wanted) => Object.fromEntries(wanted.map((selector) => {
    const found = document.querySelector(selector);
    if (!found) return [selector, null];
    const { x, y, width, height } = found.getBoundingClientRect();
    return [selector, { x, y, width, height }];
  })), selectors);
}

export async function showOrdinaryNotice(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const actionStatusUrl = '/action-status.ts';
    const { reportHeaderError } = await import(actionStatusUrl);
    reportHeaderError({ source: 'Harness', message: 'an ordinary notice' });
  });
  await page.locator('#header-error-notice').waitFor({ state: 'visible', timeout: NOTICE_TIMEOUT_MS });
}

async function clickPastOpenDialog(page: Page, control: Locator): Promise<void> {
  if (await page.locator('.dialog-overlay').count() > 0) return control.dispatchEvent('click');
  return control.click();
}

export async function dismissOrdinaryNotice(page: Page): Promise<void> {
  await clickPastOpenDialog(page, page.locator('#header-error-notice').getByRole('button', { name: 'Dismiss', exact: true }));
  await page.locator('#header-error-notice').waitFor({ state: 'hidden', timeout: NOTICE_TIMEOUT_MS });
}

export async function showTipNoticeUnseen(page: Page): Promise<void> {
  await page.evaluate(async (starClaimKey) => {
    window.harnessTipSeenCount = 0;
    localStorage.removeItem(starClaimKey);
    if (!window.harnessStarClaimCounterInstalled) {
      window.harnessStarClaimCounterInstalled = true;
      const setItemBeforeHarness = Storage.prototype.setItem;
      Storage.prototype.setItem = function countStarClaim(key: string, value: string) {
        if (key === starClaimKey) window.harnessTipSeenCount = (window.harnessTipSeenCount ?? 0) + 1;
        setItemBeforeHarness.call(this, key, value);
      };
    }
    const bannersUrl = '/boot/Banners.tsx';
    const { showStarNotice } = await import(bannersUrl);
    showStarNotice();
  }, STAR_CLAIM_KEY);
  await page.locator(TIP_NOTICE).waitFor({ state: 'attached', timeout: NOTICE_TIMEOUT_MS });
}

export async function showTipNotice(page: Page): Promise<void> {
  await showTipNoticeUnseen(page);
  await page.locator(TIP_NOTICE).waitFor({ state: 'visible', timeout: NOTICE_TIMEOUT_MS });
  await page.waitForFunction(() => window.harnessTipSeenCount === 1, undefined, { timeout: NOTICE_TIMEOUT_MS });
}

export async function tipSeenCountOf(page: Page): Promise<number> {
  return page.evaluate(() => window.harnessTipSeenCount ?? 0);
}

export async function dismissTipNotice(page: Page): Promise<void> {
  await clickPastOpenDialog(page, page.locator(TIP_NOTICE).getByRole('button', { name: 'Dismiss', exact: true }));
  await page.locator(TIP_NOTICE).waitFor({ state: 'hidden', timeout: NOTICE_TIMEOUT_MS });
}

export async function assertNothingMovesWhile(page: Page, place: string, shownThing: string, steadySelectors: readonly string[], show: () => Promise<void>, dismiss: () => Promise<void>): Promise<void> {
  const before = await steadyBoxesOf(page, steadySelectors);
  await show();
  const during = await steadyBoxesOf(page, steadySelectors);
  await dismiss();
  const after = await steadyBoxesOf(page, steadySelectors);
  assert.deepEqual(during, before, `showing ${shownThing} moves nothing in ${place}`);
  assert.deepEqual(after, before, `dismissing ${shownThing} moves nothing in ${place}`);
}
