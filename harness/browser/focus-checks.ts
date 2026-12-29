import assert from 'node:assert/strict';
import type { Locator } from 'playwright-core';

const FOCUS_TIMEOUT_MS = 2_000;

export async function expectFocusInside(target: Locator, message: string): Promise<void> {
  const focusedTarget = target.and(target.page().locator(':focus-within'));
  const isFocusInside = await focusedTarget.waitFor({ state: 'attached', timeout: FOCUS_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(isFocusInside, true, message);
}
