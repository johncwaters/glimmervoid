import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { pollFor } from './review-changes.ts';

const PANE_TIMEOUT_MS = 5000;

interface ClosedDisplayOptions {
  page: Page;
  displaySelector: string;
  shotPrefix: string;
}

interface ViewStepsOptions extends ClosedDisplayOptions {
  statValues: () => Promise<string[]>;
  sendAgentCommand: (command: string) => Promise<void>;
}

export async function verifyViewSteps({ page, displaySelector, shotPrefix, statValues, sendAgentCommand }: ViewStepsOptions): Promise<void> {
  await page.screenshot({ path: `${shotPrefix}--closed.png` });
  const showDisplay = page.locator('.pane-group[data-pane="terminal"] [data-action="show-session-display"]');
  const older = page.locator('.pane-group[data-pane="display"] [data-action="show-older-display"]');
  const newer = page.locator('.pane-group[data-pane="display"] [data-action="show-newer-display"]');
  await showDisplay.click();
  await page.locator(displaySelector).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  assert.deepEqual(await statValues(), ['5,000'], 'Show display brings back the view that was closed');
  assert.equal(await showDisplay.count(), 0, 'Show display leaves while the display is open');
  assert.equal(await newer.isDisabled(), true, 'the newest view has nothing newer');
  await older.click();
  await pollFor('Older view steps back', PANE_TIMEOUT_MS, async () => ((await statValues()).join() === '4,812' ? true : null));
  assert.equal(await older.isDisabled(), true, 'the oldest view has nothing older');
  await page.screenshot({ path: `${shotPrefix}--older-view.png` });
  await newer.click();
  await pollFor('Newer view steps forward', PANE_TIMEOUT_MS, async () => ((await statValues()).join() === '5,000' ? true : null));
  await older.click();
  await pollFor('Older view steps back again', PANE_TIMEOUT_MS, async () => ((await statValues()).join() === '4,812' ? true : null));
  const close = page.locator('.pane-group[data-pane="display"] [data-action="close-session-display"]');
  await close.click();
  await page.locator(displaySelector).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await sendAgentCommand('display-restore');
  await page.locator(displaySelector).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  assert.deepEqual(await statValues(), ['4,812'], 'display restore brings back the view the operator closed');
  await close.click();
  await page.locator(displaySelector).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
}

export async function verifyPhoneShowsClosedDisplay({ page, displaySelector, shotPrefix }: ClosedDisplayOptions): Promise<void> {
  const view = page.locator(`${displaySelector} .display-view`);
  const close = page.locator(`${displaySelector} [data-action="close-session-display"]`);
  await close.click();
  await view.waitFor({ state: 'detached', timeout: PANE_TIMEOUT_MS });
  await page.locator(`${displaySelector} .quiet-void[data-painted]`).waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--empty.png` });
  await page.locator(`${displaySelector} [data-action="show-session-display"]`).click();
  await view.waitFor({ timeout: PANE_TIMEOUT_MS });
  await close.click();
  await view.waitFor({ state: 'detached', timeout: PANE_TIMEOUT_MS });
}
