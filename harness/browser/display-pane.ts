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

async function verifySurfacedDoc(page: Page, projectDirectory: string, shotPrefix: string): Promise<void> {
  await sendAgentCommand(page, 'doc-surface');
  await page.locator(`${DISPLAY_PANE} .display-doc`).waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-card`).last().getAttribute('aria-label'), 'display-notes.md', 'the newest item, the surfaced doc, renders on top as the last child of the bottom-pinned list');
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
  await editDocThenHide(page, ' Typed before hiding.');
  await pollFor('hiding mid-edit saves the typed text first', PANE_TIMEOUT_MS, async () => (fs.readFileSync(notesPath, 'utf8').includes('Typed before hiding.') ? true : null));
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  await editDocThenHide(page, ' Lost to a rewrite.', () => fs.writeFileSync(notesPath, '# Rewritten by the agent\n'));
  await page.getByRole('button', { name: 'Discard', exact: true }).waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await editor.count(), 1, 'a save that fails on hide keeps the editor open behind the discard question');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await page.locator('#header-error-notice').getByRole('button', { name: 'Dismiss' }).click();
  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
}

async function editDocThenHide(page: Page, typedText: string, beforeHide: () => void = () => {}): Promise<void> {
  await page.locator(`${DISPLAY_PANE} [data-action="edit-session-doc"]`).click();
  const editor = page.locator(`${DISPLAY_PANE} .display-doc-editor`);
  await editor.locator('.doc-markup-paper .doc-markup-text').last().click();
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(typedText);
  beforeHide();
  await page.locator('.pane-group[data-pane="display"] [data-action="hide-session-display"]').click();
}

export async function verifyDisplayPane({ page, sessionId, projectDirectory, shotPrefix }: DisplayPaneOptions): Promise<string> {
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
  await verifySurfacedDoc(page, projectDirectory, shotPrefix);
  await sendAgentCommand(page, 'display-clear');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await page.locator(DISPLAY_PANE).isVisible(), true, 'a surfaced doc keeps the pane open after the displays clear');
  await page.locator('.pane-group[data-pane="display"] [data-action="hide-session-display"]').click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  return 'malformed refused, stats table and bars shown without focus moving, same id replaced, hidden by its control, reopened on a new post, kept hidden by a partial clear, a surfaced doc listed, edited and saved in the pane, cleared';
}
