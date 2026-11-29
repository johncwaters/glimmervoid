import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import { verifyComboboxArrows, verifyListThemes, verifyTabStaysInside } from './combobox-checks.ts';

const DIALOG_TIMEOUT_MS = 20_000;
const FIND_MODEL_NAME = 'Find or type a model';

export interface AddSessionPickerCheckResult {
  ok: boolean;
  detail: string;
}

const HIGHLIGHT_POLL_MS = 50;
const HIGHLIGHT_TIMEOUT_MS = 2_000;

async function expectHighlightedKey(list: Locator, expectedKey: string | null, message: string): Promise<void> {
  const deadline = Date.now() + HIGHLIGHT_TIMEOUT_MS;
  let highlightedKey: string | null = null;
  while (Date.now() < deadline) {
    highlightedKey = await list.evaluate((element) => element.querySelector('[role="option"][data-highlighted]')?.getAttribute('data-key') ?? null);
    if (highlightedKey === expectedKey) return;
    await new Promise((resolve) => setTimeout(resolve, HIGHLIGHT_POLL_MS));
  }
  assert.equal(highlightedKey, expectedKey, message);
}

async function verifyAgentListboxKeys(page: Page, dialog: Locator): Promise<void> {
  const agentList = dialog.getByRole('listbox', { name: 'Agents' });
  const agentOptions = agentList.getByRole('option');
  await agentOptions.first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const optionKeys = await agentOptions.evaluateAll((options) => options.map((option) => option.getAttribute('data-key')));
  assert.ok(optionKeys.length > 1, `the agent list has more than one agent to move through (${optionKeys.join(', ')})`);
  await agentOptions.first().focus();
  await expectHighlightedKey(agentList, optionKeys[0], 'the first agent takes the highlight');
  await page.keyboard.press('ArrowDown');
  await expectHighlightedKey(agentList, optionKeys[1], 'ArrowDown moves to the next agent');
  await page.keyboard.press('End');
  await expectHighlightedKey(agentList, optionKeys[optionKeys.length - 1], 'End moves to the last agent');
  await page.keyboard.press('Home');
  await expectHighlightedKey(agentList, optionKeys[0], 'Home moves to the first agent');
  await agentOptions.filter({ hasText: 'Claude Code' }).focus();
  await page.keyboard.press('Enter');
  await dialog.locator('#add-session-pick:not([data-slot="agent"])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function verifyModelFind(page: Page, dialog: Locator): Promise<void> {
  await dialog.locator('.add-session-word').nth(2).click();
  const modelPick = dialog.locator('#add-session-pick[data-slot="model"]');
  await modelPick.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await verifyComboboxArrows(page, modelPick, FIND_MODEL_NAME, 'model');
  const findInput = modelPick.getByRole('combobox', { name: FIND_MODEL_NAME });
  await verifyListThemes(page, '.add-session-dialog #add-session-pick', findInput, 'Add Session model');
  const unpickedModel = modelPick.locator('[role="option"][aria-selected="false"][data-key^="native:"]').first();
  const unpickedKey = await unpickedModel.getAttribute('data-key');
  const unpickedLabel = (await unpickedModel.locator('.add-session-row-name').textContent()) ?? '';
  await findInput.fill(unpickedLabel);
  assert.equal(await findInput.inputValue(), unpickedLabel, 'the find field shows the typed query');
  await page.keyboard.press('Enter');
  await dialog.locator('#add-session-pick:not([data-slot="model"])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const pickedSlot = await dialog.locator('#add-session-pick').getAttribute('data-slot');
  if (pickedSlot === 'effort') {
    const effortList = dialog.getByRole('listbox', { name: 'Models' });
    assert.equal(await effortList.getByRole('option').count() > 0, true, `typing ${unpickedKey} and Enter with nothing highlighted opens its effort step`);
  }
}

async function verifyEscapeReturnsFocus(page: Page, dialog: Locator, trigger: Locator): Promise<void> {
  await dialog.locator('.add-session-word').nth(3).click();
  const projectFind = dialog.getByRole('combobox', { name: 'Find a project, or #128 for an issue' });
  await projectFind.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await projectFind.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await trigger.evaluate((element) => element === document.activeElement), true, 'Escape from the find field closes the dialog and returns focus to its trigger');
}

async function verifyWorkspacePicks(page: Page, dialog: Locator, trigger: Locator): Promise<void> {
  await trigger.focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await dialog.locator('.add-session-word').nth(3).click();
  await dialog.locator('#add-session-pick [role="option"]', { hasText: 'Several repos' }).click({ timeout: DIALOG_TIMEOUT_MS });
  await dialog.locator('#add-session-pick[data-slot="agent"] [role="option"]', { hasText: 'Claude Code' }).click({ timeout: DIALOG_TIMEOUT_MS });
  const workspace = dialog.locator('#add-session-workspace');
  const findRepository = workspace.getByRole('combobox', { name: 'Find a repository' });
  await findRepository.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const pickedRepos = workspace.locator('[role="option"][aria-selected="true"]');
  await workspace.locator('[role="option"]', { hasText: 'scan-alpha' }).click();
  await pickedRepos.first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await pickedRepos.count(), 1, 'clicking a repo picks it');
  await findRepository.focus();
  await page.keyboard.press('Backspace');
  assert.equal(await pickedRepos.count(), 1, 'Backspace in the empty find field keeps every picked repo');
  await findRepository.pressSequentially('scan');
  await page.keyboard.press('ControlOrMeta+a');
  const selectedLength = await findRepository.evaluate((element: HTMLInputElement) => (element.selectionEnd ?? 0) - (element.selectionStart ?? 0));
  assert.equal(selectedLength, 'scan'.length, 'Ctrl+A in the find field selects its text');
  assert.equal(await pickedRepos.count(), 1, 'Ctrl+A in the find field picks no repo');
  await page.keyboard.press('Shift+ArrowDown');
  assert.equal(await pickedRepos.count(), 1, 'Shift+ArrowDown in the find field picks no repo');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await trigger.evaluate((element) => element === document.activeElement), true, 'Escape from the workspace find field closes the dialog and returns focus to its trigger');
}

export async function verifyAddSessionPicker(page: Page): Promise<AddSessionPickerCheckResult> {
  const trigger = page.locator('[data-action="add-session"]:visible').first();
  if (await trigger.count() === 0) await page.locator('button[data-action="back-to-board"]').first().click();
  await trigger.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.locator('.add-session-dialog');
  await dialog.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  try {
    await verifyAgentListboxKeys(page, dialog);
    await verifyModelFind(page, dialog);
    await verifyTabStaysInside(page, dialog, 'Add Session dialog');
    await verifyEscapeReturnsFocus(page, dialog, trigger);
    await verifyWorkspacePicks(page, dialog, trigger);
    return { ok: true, detail: 'agent list arrows, model find arrows and Enter, every theme, Tab inside, Escape returns focus, workspace Backspace and Ctrl+A keep picks' };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
