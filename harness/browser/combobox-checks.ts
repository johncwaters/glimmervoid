import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';

const FOCUSABLE_SELECTOR = 'button:not([hidden]):not(:disabled), input:not([tabindex="-1"]), [tabindex="0"]';
const STEP_TIMEOUT_MS = 20_000;
const LISTED_MATCHES = 5;
const FIND_MODEL_NAME = 'Find or type a model';

export async function activeOptionKeyOf(findInput: Locator): Promise<string | null> {
  return findInput.evaluate((input) => {
    const activeId = input.getAttribute('aria-activedescendant');
    return activeId === null ? null : document.getElementById(activeId)?.getAttribute('data-key') ?? null;
  });
}

export async function verifyComboboxArrows(page: Page, panel: Locator, comboboxName: string, optionNoun: string): Promise<void> {
  const findInput = panel.getByRole('combobox', { name: comboboxName });
  const optionKeys = await panel.locator('[role="option"]').evaluateAll((options) => options.map((option) => option.getAttribute('data-key')));
  assert.ok(optionKeys.length > 1, `the ${optionNoun} list has more than one option to move through (${optionKeys.join(', ')})`);
  await findInput.focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await activeOptionKeyOf(findInput), optionKeys[0], `ArrowDown from the find field highlights the first ${optionNoun}`);
  await page.keyboard.press('ArrowDown');
  assert.equal(await activeOptionKeyOf(findInput), optionKeys[1], `ArrowDown again highlights the next ${optionNoun}`);
  await page.keyboard.press('End');
  assert.equal(await activeOptionKeyOf(findInput), optionKeys[optionKeys.length - 1], `End highlights the last ${optionNoun}`);
  await page.keyboard.press('Home');
  assert.equal(await activeOptionKeyOf(findInput), optionKeys[0], `Home highlights the first ${optionNoun}`);
}

export async function verifyTabStaysInside(page: Page, container: Locator, containerNoun: string): Promise<void> {
  const focusableCount = await container.evaluate((element, selector) => element.querySelectorAll(selector).length, FOCUSABLE_SELECTOR);
  for (const tabKey of ['Tab', 'Shift+Tab']) {
    for (let press = 0; press < focusableCount + 2; press += 1) {
      await page.keyboard.press(tabKey);
      assert.equal(await container.evaluate((element) => element.contains(document.activeElement)), true, `${tabKey} keeps focus inside the open ${containerNoun} (press ${press})`);
    }
  }
}

export async function verifyListThemes(page: Page, panelSelector: string, findInput: Locator, listNoun: string): Promise<void> {
  await findInput.focus();
  await page.keyboard.press('ArrowDown');
  const unstyledByTheme = await page.evaluate(async ({ themeModuleUrl, selector }) => {
    const themeModule = (await import(themeModuleUrl)) as { getThemeList: () => { id: string }[]; applyTheme: (themeId: string) => void; currentThemeColors: () => { id: string | null } };
    const shownThemeId = themeModule.currentThemeColors().id;
    const findings: string[] = [];
    for (const theme of themeModule.getThemeList()) {
      themeModule.applyTheme(theme.id);
      const panel = document.querySelector(selector);
      const list = panel?.querySelector('[role="listbox"]');
      const highlighted = panel?.querySelector('[role="option"][data-highlighted]');
      const input = panel?.querySelector('input[role="combobox"]');
      if (!(list instanceof HTMLElement) || !(highlighted instanceof HTMLElement) || !(input instanceof HTMLElement)) {
        findings.push(`${theme.id}: the open panel lacks its list, highlighted option or find field`);
        continue;
      }
      const listStyle = getComputedStyle(list);
      if (listStyle.listStyleType !== 'none' || listStyle.paddingLeft !== '0px') findings.push(`${theme.id}: the list keeps browser list styling (${listStyle.listStyleType}, padding ${listStyle.paddingLeft})`);
      for (const option of panel?.querySelectorAll<HTMLElement>('[role="option"]') ?? []) {
        if (getComputedStyle(option).display === 'list-item') findings.push(`${theme.id}: option ${option.dataset.key} renders as a bare list item`);
      }
      if (getComputedStyle(highlighted).backgroundColor === 'rgba(0, 0, 0, 0)') findings.push(`${theme.id}: the highlighted option has no highlight background`);
      if (getComputedStyle(input).borderTopStyle === 'inset') findings.push(`${theme.id}: the find field keeps the browser border`);
    }
    if (shownThemeId !== null) themeModule.applyTheme(shownThemeId);
    return findings;
  }, { themeModuleUrl: '/theme.ts', selector: panelSelector });
  assert.deepEqual(unstyledByTheme, [], `every theme styles the ${listNoun} list, its highlighted option and the find field`);
}

async function showSlot(dialog: Locator, slot: 'agent' | 'model'): Promise<void> {
  const pick = dialog.locator('#add-session-pick');
  if (await pick.getAttribute('data-slot') !== slot) await dialog.locator(`.add-session-word[data-slot="${slot}"]`).click();
  await dialog.locator(`#add-session-pick[data-slot="${slot}"]`).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function pickAgent(dialog: Locator, agentId: string): Promise<void> {
  await showSlot(dialog, 'agent');
  await dialog.locator(`#add-session-pick [role="option"][data-key="${agentId}"]`).click();
  await dialog.locator('#add-session-pick:not([data-slot="agent"])').waitFor({ timeout: STEP_TIMEOUT_MS });
}

export async function verifyModelFind(page: Page, dialog: Locator): Promise<void> {
  await showSlot(dialog, 'model');
  const modelPick = dialog.locator('#add-session-pick[data-slot="model"]');
  await verifyComboboxArrows(page, modelPick, FIND_MODEL_NAME, 'model');
  const findInput = modelPick.getByRole('combobox', { name: FIND_MODEL_NAME });
  await verifyListThemes(page, '.add-session-dialog #add-session-pick', findInput, 'Add Session model');
  const unpickedModel = modelPick.locator('[role="option"][aria-selected="false"][data-key^="native:"]').first();
  const unpickedKey = await unpickedModel.getAttribute('data-key');
  const unpickedLabel = (await unpickedModel.locator('.add-session-row-name').textContent()) ?? '';
  await findInput.fill(unpickedLabel);
  assert.equal(await findInput.inputValue(), unpickedLabel, 'the find field shows the typed query');
  await page.keyboard.press('Enter');
  await dialog.locator('#add-session-pick:not([data-slot="model"])').waitFor({ timeout: STEP_TIMEOUT_MS });
  const pickedSlot = await dialog.locator('#add-session-pick').getAttribute('data-slot');
  if (pickedSlot === 'effort') {
    const effortList = dialog.getByRole('listbox', { name: 'Models' });
    assert.equal(await effortList.getByRole('option').count() > 0, true, `typing ${unpickedKey} and Enter with nothing highlighted opens its effort step`);
  }
}

export async function verifyLongModelList(dialog: Locator): Promise<void> {
  await pickAgent(dialog, 'pi');
  await showSlot(dialog, 'model');
  const pick = dialog.locator('#add-session-pick');
  const list = pick.locator('.add-session-list');
  const status = pick.locator('.add-session-list-status');
  const options = pick.locator('[role="option"]');
  const find = pick.locator('.add-session-find');
  await status.filter({ hasText: /^Type to find one of \d+ models$/ }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(await options.count(), 0, 'a long list shows no model before a search');
  const listBox = await list.boundingBox();

  await find.fill('deepseek flash');
  await status.filter({ hasText: /match/ }).waitFor({ timeout: STEP_TIMEOUT_MS });
  const matchIds = await options.evaluateAll((rows) => rows.map((row) => row.textContent?.trim() ?? ''));
  assert.ok(matchIds.length <= LISTED_MATCHES + 1, `a search lists at most ${LISTED_MATCHES} models and the typed text (${matchIds.join(', ')})`);
  assert.deepEqual(await list.boundingBox(), listBox, 'the list keeps its place and size while it is searched');

  await find.fill('no such model');
  await status.filter({ hasText: /^No matches$/ }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await list.boundingBox(), listBox, 'the list keeps its place and size with no match');
  await find.fill('');
  await pickAgent(dialog, 'claude-code');
}
