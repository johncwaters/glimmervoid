import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { pollFor } from './review-changes.ts';

const PANE_TIMEOUT_MS = 5000;
const REFUSAL_SETTLE_MS = 800;
const DISPLAY_PANE = '#focus-pane-display';
const TERMINAL_INPUT = '#focus-pane-terminal textarea';

interface DisplayPaneOptions {
  page: Page;
  sessionId: string;
  shotPrefix: string;
}

async function sendAgentCommand(page: Page, command: string): Promise<void> {
  await page.locator(TERMINAL_INPUT).focus();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

async function isTerminalFocused(page: Page): Promise<boolean> {
  return page.evaluate((terminalInput) => document.activeElement === document.querySelector(terminalInput), TERMINAL_INPUT);
}

async function statValues(page: Page): Promise<string[]> {
  return page.locator(`${DISPLAY_PANE} .display-stat-value`).allTextContents();
}

export async function verifyDisplayPane({ page, sessionId, shotPrefix }: DisplayPaneOptions): Promise<string> {
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${sessionId}"]`).waitFor();
  await sendAgentCommand(page, 'display-malformed');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await page.locator(DISPLAY_PANE).isVisible(), false, 'a malformed display opens no pane');

  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  await page.locator(`${DISPLAY_PANE} .display-card`).waitFor();
  assert.deepEqual(await statValues(page), ['4,812'], 'the stats block shows the posted value');
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-table tbody tr`).count(), 2, 'the table block shows its rows');
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-bar`).count(), 2, 'the bars block shows its bars');
  assert.equal(await isTerminalFocused(page), true, 'the display opens without taking focus from the terminal');
  await page.screenshot({ path: `${shotPrefix}--display-shown.png` });

  await sendAgentCommand(page, 'display-replace');
  await pollFor('the same id replaces the display in place', PANE_TIMEOUT_MS, async () => ((await statValues(page)).join() === '5,000' ? true : null));
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-card`).count(), 1, 'a replaced display is not shown twice');

  await page.locator('.pane-group[data-pane="display"] [data-action="hide-session-display"]').click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await pollFor('the hide control hands focus back to the terminal', PANE_TIMEOUT_MS, async () => ((await isTerminalFocused(page)) ? true : null));

  await sendAgentCommand(page, 'display-post-other');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  await page.locator('.pane-group[data-pane="display"] [data-action="hide-session-display"]').click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await sendAgentCommand(page, 'display-clear-other');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await page.locator(DISPLAY_PANE).isVisible(), false, 'clearing one display keeps a hidden pane hidden');

  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  await sendAgentCommand(page, 'display-clear');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  return 'malformed refused, stats table and bars shown without focus moving, same id replaced, hidden by its control, reopened on a new post, kept hidden by a partial clear, cleared';
}
