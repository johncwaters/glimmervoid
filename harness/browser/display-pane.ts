import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { pollFor } from './review-changes.ts';

const PANE_TIMEOUT_MS = 5000;
const REFUSAL_SETTLE_MS = 800;
const DISPLAY_PANE = '#focus-pane-display';
const TERMINAL_INPUT = '#focus-pane-terminal textarea';
const LINE_END_KEY = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';

interface DisplayPaneOptions {
  page: Page;
  sessionId: string;
  projectDirectory: string;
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

async function viewOffsetFromPaneTop(page: Page): Promise<number> {
  const paneBox = await page.locator(DISPLAY_PANE).boundingBox();
  const viewBox = await page.locator(`${DISPLAY_PANE} .display-view`).boundingBox();
  assert.ok(paneBox && viewBox, 'the pane and its view have boxes');
  return viewBox.y - paneBox.y;
}

async function verifyComposedView(page: Page): Promise<void> {
  const view = page.locator(`${DISPLAY_PANE} .display-view`);
  await view.waitFor();
  assert.ok(await viewOffsetFromPaneTop(page) < 40, 'the view starts at the top of the pane, not pinned to its bottom');
  assert.deepEqual(await statValues(page), ['4,812'], 'the metric shows the posted value');
  assert.equal(await view.locator('.display-grid .display-card[aria-label="Launch"] .ui-tag').textContent(), 'deploy ok', 'a card in a grid holds its badge');
  assert.equal(await view.locator('.display-progress .ui-meter').getAttribute('aria-valuenow'), '70', 'the progress meter shows its share');
  assert.equal(await view.locator('.display-stack[data-direction="row"] .display-line-stroke').count(), 1, 'a row stack holds the line chart');
  assert.equal(await view.locator('.display-table tbody tr').count(), 2, 'the table shows its rows');
  assert.equal(await view.locator('.display-bar').count(), 2, 'the first tab shows the bar chart');
  await view.getByRole('tab', { name: 'Notes' }).click();
  await view.locator('.display-text', { hasText: 'Paid signups dipped' }).waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await view.locator('.display-bar').count(), 0, 'switching tabs swaps the panel');
}

async function verifySurfacedDoc(page: Page, projectDirectory: string, shotPrefix: string): Promise<void> {
  await sendAgentCommand(page, 'doc-surface');
  await page.locator(`${DISPLAY_PANE} .display-doc[aria-label="display-notes.md"]`).waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-view`).count(), 0, 'the surfaced doc replaces the view as the pane holds one item');
  await page.locator(`${DISPLAY_PANE} [data-action="edit-session-doc"]`).click();
  const editor = page.locator(`${DISPLAY_PANE} .display-doc-editor`);
  await editor.waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--doc-editing.png` });
  await editor.locator('.doc-markup-paper .doc-markup-text', { hasText: 'First draft.' }).click();
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(' Edited in the pane.');
  await editor.locator('.doc-editor-status-text', { hasText: /^Saved$/ }).waitFor({ timeout: PANE_TIMEOUT_MS });
  const notesPath = path.join(projectDirectory, 'display-notes.md');
  await pollFor('saving writes the surfaced doc', PANE_TIMEOUT_MS, async () => (fs.readFileSync(notesPath, 'utf8').includes('Edited in the pane.') ? true : null));
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'detached', timeout: PANE_TIMEOUT_MS });
  await page.locator(`${DISPLAY_PANE} .display-doc`).waitFor();
  await editDocThenClose(page, ' Typed before closing.');
  await pollFor('closing mid-edit saves the typed text first', PANE_TIMEOUT_MS, async () => (fs.readFileSync(notesPath, 'utf8').includes('Typed before closing.') ? true : null));
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await sendAgentCommand(page, 'doc-surface');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  await editDocThenClose(page, ' Lost to a rewrite.', () => fs.writeFileSync(notesPath, '# Rewritten by the agent\n'));
  await page.getByRole('button', { name: 'Discard', exact: true }).waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await editor.count(), 1, 'a save that fails on close keeps the editor open behind the discard question');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await page.locator('#header-error-notice').getByRole('button', { name: 'Dismiss' }).click();
  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
}

async function editDocThenClose(page: Page, typedText: string, beforeClose: () => void = () => {}): Promise<void> {
  await page.locator(`${DISPLAY_PANE} [data-action="edit-session-doc"]`).click();
  const editor = page.locator(`${DISPLAY_PANE} .display-doc-editor`);
  await editor.locator('.doc-markup-paper .doc-markup-text').last().click();
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(typedText);
  beforeClose();
  await page.locator('.pane-group[data-pane="display"] [data-action="close-session-display"]').click();
}

export async function verifyDisplayPane({ page, sessionId, projectDirectory, shotPrefix }: DisplayPaneOptions): Promise<string> {
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${sessionId}"]`).waitFor();
  await sendAgentCommand(page, 'display-malformed');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await page.locator(DISPLAY_PANE).isVisible(), false, 'a malformed display opens no pane');

  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  await page.locator(`${DISPLAY_PANE} .display-view`).waitFor();
  assert.equal(await isTerminalFocused(page), true, 'the display opens without taking focus from the terminal');
  await page.screenshot({ path: `${shotPrefix}--display-shown.png` });
  await verifyComposedView(page);

  await sendAgentCommand(page, 'display-replace');
  await pollFor('a second show replaces the whole view', PANE_TIMEOUT_MS, async () => ((await statValues(page)).join() === '5,000' ? true : null));
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-view`).count(), 1, 'the pane holds one view');
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-table`).count(), 0, 'nothing of the replaced view is left');

  await page.locator('.pane-group[data-pane="display"] [data-action="close-session-display"]').click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await pollFor('the close control hands focus back to the terminal', PANE_TIMEOUT_MS, async () => ((await isTerminalFocused(page)) ? true : null));
  await page.reload();
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${sessionId}"]`).waitFor();
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await page.locator(DISPLAY_PANE).isVisible(), false, 'a closed view stays gone after a reload');

  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  await verifySurfacedDoc(page, projectDirectory, shotPrefix);
  await sendAgentCommand(page, 'display-clear');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  return 'malformed tree refused, a composed view of grid, card, badge, progress, row stack, line chart, table and tabs shown from the pane top without focus moving, replaced whole by the next show, closed for good across a reload until the agent shows again, a surfaced doc shown as the one item, edited and saved in the pane, closed docs staying gone after the view clears';
}
