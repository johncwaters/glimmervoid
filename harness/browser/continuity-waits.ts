import type { Page } from 'playwright-core';
import { CLIENT_MESSAGE_CLASS } from '../../shared/contracts/control/message-classes.ts';

const SECRET_CARD_TIMEOUT_MS = 10_000;

export function isControlRequestFrame(frameType: string): boolean {
  if (!Object.hasOwn(CLIENT_MESSAGE_CLASS, frameType)) return true;
  return CLIENT_MESSAGE_CLASS[frameType as keyof typeof CLIENT_MESSAGE_CLASS] !== 'signal';
}

export function shownSecretCards(page: Page): Promise<number> {
  return page.locator('.secret-request').count();
}

export async function waitForSecretCards(page: Page, expectedCount: number, problem: string): Promise<void> {
  await page.waitForFunction((count) => document.querySelectorAll('.secret-request').length === count, expectedCount, { timeout: SECRET_CARD_TIMEOUT_MS })
    .catch(async () => { throw new Error(`${problem}: shown ${await shownSecretCards(page)} times`); });
}
