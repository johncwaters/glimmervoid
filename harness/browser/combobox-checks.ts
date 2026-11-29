import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';

const FOCUSABLE_SELECTOR = 'button:not([hidden]):not(:disabled), input:not([tabindex="-1"]), [tabindex="0"]';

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
