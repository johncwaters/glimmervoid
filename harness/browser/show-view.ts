import type { Locator, Page } from 'playwright-core';

export function viewKey(page: Page, view: string): Locator {
  return page.locator(`[id="view-key-${view}"]`);
}

export function moreRow(page: Page, view: string): Locator {
  return page.locator(`[id="more-row-${view}"]`);
}

export function phoneKey(page: Page, screen: string): Locator {
  return page.locator(`[id="phone-key-${screen}"]`);
}

export async function showView(page: Page, view: string): Promise<void> {
  const isPhone = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  const keyOf = isPhone ? phoneKey : viewKey;
  if (await keyOf(page, view).count() > 0) return keyOf(page, view).click();
  await keyOf(page, 'more').click();
  await moreRow(page, view).click();
}
