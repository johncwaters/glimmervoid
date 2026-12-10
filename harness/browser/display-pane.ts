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
  const editor = page.locator(`${DISPLAY_PANE} .display-doc-editor`);
  const notesPath = path.join(projectDirectory, 'display-notes.md');
  await sendAgentCommand(page, 'doc-surface');
  await editor.waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-view`).count(), 0, 'the surfaced doc replaces the view as the pane holds one item');
  await page.screenshot({ path: `${shotPrefix}--doc-editing.png` });
  await typeIntoDoc(page, ' Edited in the pane.');
  await editor.locator('.doc-editor-status-text', { hasText: /^Saved$/ }).waitFor({ timeout: PANE_TIMEOUT_MS });
  await pollFor('saving writes the surfaced doc', PANE_TIMEOUT_MS, async () => (fs.readFileSync(notesPath, 'utf8').includes('Edited in the pane.') ? true : null));

  await typeIntoDoc(page, ' Typed before the next show.');
  await sendAgentCommand(page, 'display-post');
  await page.locator(`${DISPLAY_PANE} .display-view`).waitFor({ timeout: PANE_TIMEOUT_MS });
  await editor.waitFor({ state: 'detached', timeout: PANE_TIMEOUT_MS });
  assert.ok(fs.readFileSync(notesPath, 'utf8').includes('Typed before the next show.'), 'the next show saves the open doc before replacing it');

  await sendAgentCommand(page, 'doc-surface');
  await editor.waitFor({ timeout: PANE_TIMEOUT_MS });
  await typeIntoDoc(page, ' Lost to a rewrite.');
  fs.writeFileSync(notesPath, '# Rewritten by the agent\n');
  await sendAgentCommand(page, 'display-post');
  await page.getByRole('button', { name: 'Discard', exact: true }).waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await editor.count(), 1, 'a save that fails before the next show keeps the editor open behind the discard question');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await page.locator(`${DISPLAY_PANE} .display-view`).waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.locator('#header-error-notice').getByRole('button', { name: 'Dismiss' }).click();

  await sendAgentCommand(page, 'doc-surface');
  await editor.waitFor({ timeout: PANE_TIMEOUT_MS });
  await typeIntoDoc(page, ' Typed before closing.');
  await page.locator('.pane-group[data-pane="display"] [data-action="close-session-display"]').click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  assert.ok(fs.readFileSync(notesPath, 'utf8').includes('Typed before closing.'), 'closing mid-edit saves the typed text first');

  await sendAgentCommand(page, 'doc-surface');
  await editor.waitFor({ timeout: PANE_TIMEOUT_MS });
  await editor.locator('[data-action="close-doc-editor"]').click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
}

async function typeIntoDoc(page: Page, typedText: string): Promise<void> {
  await page.locator(`${DISPLAY_PANE} .display-doc-editor .doc-markup-paper .doc-markup-text`).last().click();
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(typedText);
}

const SWITCH_SETTLE_MS = 1500;

interface SentGridMessage {
  sessionId: string;
  message: string;
}

declare global {
  interface Window {
    harnessGridMessages: SentGridMessage[];
  }
}

async function recordGridMessages(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.harnessGridMessages = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function sendAndRecordGrid(this: WebSocket, payload: Parameters<WebSocket['send']>[0]) {
      const sessionId = decodeURIComponent(new URL(this.url).pathname.split('/terminals/')[1] ?? '');
      const isGridMessage = typeof payload === 'string' && (payload.includes('"claim"') || payload.includes('"unview"'));
      if (sessionId && isGridMessage) window.harnessGridMessages.push({ sessionId, message: payload });
      send.call(this, payload);
    };
  });
}

async function switchAndReadGridMessages(page: Page, arrivingSessionId: string): Promise<SentGridMessage[]> {
  await page.evaluate(() => { window.harnessGridMessages = []; });
  await page.locator(`.focus-rail .session-row[data-id="${arrivingSessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${arrivingSessionId}"]`).waitFor();
  await page.waitForTimeout(SWITCH_SETTLE_MS);
  return page.evaluate(() => window.harnessGridMessages);
}

function expectOnlyFinalGridClaims(sentMessages: SentGridMessage[], arrivingSessionId: string, departingSessionId: string, label: string): void {
  const departingMessages = sentMessages.filter((sent) => sent.sessionId === departingSessionId).map((sent) => JSON.parse(sent.message).type);
  assert.deepEqual(departingMessages, ['unview'], `${label}: the departing session only lets go of its grid, claiming nothing on the way out`);
  const arrivingClaims = sentMessages.filter((sent) => sent.sessionId === arrivingSessionId).map((sent) => sent.message);
  assert.ok(arrivingClaims.length > 0, `${label}: the arriving session claims its grid`);
  assert.equal(new Set(arrivingClaims).size, 1, `${label}: every claim of the arriving session is its final grid, never one measured in the previous session's panes (${arrivingClaims.join(' then ')})`);
}

async function verifySwitchKeepsGrid(page: Page, sessionWithDisplayId: string): Promise<void> {
  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  const cardIdsBeforeAdd = await page.locator('.focus-rail .session-row[data-id]').evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.id));
  await page.locator('.focus-rail [data-action="add-group-session"]').first().click();
  const terminalOnlySessionId = await pollFor('the added session is listed', PANE_TIMEOUT_MS, async () => {
    const cardIds = await page.locator('.focus-rail .session-row[data-id]').evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.id));
    return cardIds.find((cardId) => cardId && !cardIdsBeforeAdd.includes(cardId)) ?? null;
  });
  await page.locator(`#focus-pane-terminal .session-card[data-id="${terminalOnlySessionId}"]`).waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.waitForTimeout(SWITCH_SETTLE_MS);
  await recordGridMessages(page);
  expectOnlyFinalGridClaims(await switchAndReadGridMessages(page, sessionWithDisplayId), sessionWithDisplayId, terminalOnlySessionId, 'switching into the session with a Display pane');
  expectOnlyFinalGridClaims(await switchAndReadGridMessages(page, terminalOnlySessionId), terminalOnlySessionId, sessionWithDisplayId, 'switching into the terminal-only session');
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
  await verifySwitchKeepsGrid(page, sessionId);
  return 'malformed tree refused, a composed view of grid, card, badge, progress, row stack, line chart, table and tabs shown from the pane top without focus moving, replaced whole by the next show, closed for good across a reload until the agent shows again, a surfaced doc shown open in the editor as the one item, saved before the next show replaces it or discarded when the operator says so, saved on close, closed for good from its own close control, and switching between a session with a Display pane and one without claims only the final grid of each arriving session';
}
