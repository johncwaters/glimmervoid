import crypto from 'node:crypto';
import type { Locator, Page } from 'playwright-core';

const PHONE_MORE_SELECTOR = 'button.phone-nav-item[aria-expanded]';
const PHONE_SETTINGS_MENU_SELECTOR = 'button.phone-nav-menu-item[data-screen="settings"]';
const DESKTOP_SETTINGS_TAB_SELECTOR = '#header-tabs button';
const SETTINGS_NAV_ITEM_SELECTOR = 'button.settings-view-nav-item';

export interface HooksCheckResult {
  ok: boolean;
  detail: string;
}

async function openHooksPage(page: Page): Promise<void> {
  const newHookButton = page.locator('.hooks-panel [data-action="new-hook"]');
  const { layout, hash } = await page.evaluate(() => ({
    layout: document.documentElement.dataset.layout ?? 'desktop',
    hash: location.hash,
  }));
  if (layout === 'phone' && hash === '#settings/machine-hooks') {
    await newHookButton.waitFor({ state: 'visible', timeout: 10000 });
    return;
  }
  if (layout === 'phone') {
    await page.locator(PHONE_MORE_SELECTOR).first().click();
    await page.locator(PHONE_SETTINGS_MENU_SELECTOR).first().click();
  }
  if (layout !== 'phone') {
    await page.locator(DESKTOP_SETTINGS_TAB_SELECTOR, { hasText: /^Settings$/ }).first().click();
  }
  const hooksNav = page.locator(SETTINGS_NAV_ITEM_SELECTOR, { hasText: /^Hooks$/ }).first();
  await hooksNav.waitFor({ state: 'visible', timeout: 10000 });
  await hooksNav.click();
  await newHookButton.waitFor({ state: 'visible', timeout: 10000 });
}

async function headerErrorText(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const notice = document.getElementById('header-error-notice');
    if (!notice || notice.hidden) return null;
    return notice.textContent?.trim() || 'visible header error';
  });
}

const READ_ONLY_NODES_SELECTOR = '.hooks-stats, .hooks-stat, .hooks-builtin, .hooks-builtin .ui-disclosure, .hooks-row-builtin';

async function openAndMarkReadOnlySections(page: Page): Promise<void> {
  await page.locator('.hooks-row-builtin').first().waitFor({ state: 'attached', timeout: 10000 });
  await page.evaluate((selector) => {
    for (const details of document.querySelectorAll<HTMLDetailsElement>('details.hooks-builtin, .hooks-agent-groups > details:first-child')) details.open = true;
    for (const node of document.querySelectorAll<HTMLElement>(selector)) node.dataset.harnessKept = 'yes';
  }, READ_ONLY_NODES_SELECTOR);
}

async function readOnlySectionsProblem(page: Page): Promise<string | null> {
  return page.evaluate((selector) => {
    const nodes = [...document.querySelectorAll<HTMLElement>(selector)];
    const redrawn = nodes.filter((node) => node.dataset.harnessKept !== 'yes');
    if (redrawn.length > 0) return `a hook saved redraws ${redrawn.length} of ${nodes.length} read-only nodes, the first "${redrawn[0]?.className}"`;
    if (!nodes.some((node) => node.classList.contains('hooks-row-builtin'))) return 'no built-in hook row is on the page';
    const closed = document.querySelectorAll('details.hooks-builtin:not([open]), .hooks-agent-groups > details:first-child:not([open])').length;
    return closed > 0 ? `a hook saved closes ${closed} sections the operator opened` : null;
  }, READ_ONLY_NODES_SELECTOR);
}

async function unavailableLineProblem(page: Page): Promise<string | null> {
  await page.evaluate(`import('/state/collections/hooks.ts').then((hooks) => hooks.applyHooksReport({ type: 'hooks-report', error: 'planted hooks error', hooks: [], builtinByAgent: [], agentNotes: [], events: [], projects: [] }))`);
  const warning = page.locator('.hooks-content > p.hooks-warning');
  await warning.waitFor({ state: 'visible', timeout: 5000 });
  if (await warning.textContent() !== 'planted hooks error') return `the unavailable line reads "${await warning.textContent()}"`;
  if (await page.locator('.hooks-panel [data-action="new-hook"]').count() > 0) return 'the hooks stay on the page under the unavailable line';
  await page.evaluate(`import('/state/collections/hooks.ts').then((hooks) => hooks.requestHooksReport({ force: true }))`);
  await page.locator('.hooks-panel [data-action="new-hook"]').waitFor({ state: 'visible', timeout: 5000 });
  return null;
}

interface PlantedHook {
  id?: string;
  name: string;
  event: string;
  type: string;
  command: string;
  enabled: boolean;
}

async function savePlantedHook(page: Page, hook: PlantedHook): Promise<string> {
  return page.evaluate<string>(`import('/state/actions/save-hook.ts').then(async (action) => {
    const outcome = await action.default({ hook: ${JSON.stringify(hook)} });
    if (!outcome.ok) throw new Error(outcome.error.message);
    return outcome.reply.hook.id;
  })`);
}

async function ownHooksProblem(page: Page, suffix: string): Promise<string | null> {
  const planted = (name: string, event: string): PlantedHook => ({ name: `${name} ${suffix}`, event, type: 'command', command: 'echo planted', enabled: true });
  const first = planted('Planted first', 'PostToolUse');
  const second = planted('Planted second', 'PostToolUse');
  const third = planted('Planted third', 'Stop');
  for (const hook of [first, second, third]) hook.id = await savePlantedHook(page, hook);
  const rowOf = (hook: PlantedHook): Locator => page.locator(`article.hooks-row[aria-label="${hook.name}"]`);
  const toggleOf = (hook: PlantedHook): Locator => rowOf(hook).locator('.hooks-row-actions input[type="checkbox"]');
  const keptProblem = async (hooks: PlantedHook[], cause: string): Promise<string | null> => {
    for (const hook of hooks) {
      const rowCount = await rowOf(hook).count();
      if (rowCount !== 1) return `${cause} leaves ${rowCount} rows named "${hook.name}"`;
      if (await rowOf(hook).getAttribute('data-harness-kept') !== 'yes') return `${cause} rebuilds the row "${hook.name}"`;
    }
    return null;
  };
  const filter = page.locator('.hooks-panel input[type="search"]');
  await filter.fill(suffix);
  for (const hook of [first, second, third]) await rowOf(hook).evaluate((row) => { row.dataset.harnessKept = 'yes'; });
  await rowOf(first).locator('.hooks-preview-summary').click();

  await filter.focus();
  second.command = 'echo pushed';
  await savePlantedHook(page, second);
  await rowOf(second).locator('.hooks-row-target', { hasText: 'echo pushed' }).waitFor({ state: 'visible', timeout: 5000 });
  const pushProblem = await keptProblem([first, second, third], 'a hook changed by a push');
  if (pushProblem) return pushProblem;
  if (await filter.inputValue() !== suffix) return 'a push loses the filter text';
  if (!(await filter.evaluate((input) => document.activeElement === input))) return 'a push takes the focus out of the filter';
  if (await rowOf(first).locator('details.hooks-preview[open]').count() !== 1) return 'a push closes the open preview';

  await toggleOf(first).focus();
  await page.keyboard.press('Space');
  await page.locator(`article.hooks-row[aria-label="${first.name}"][data-state="off"] input[type="checkbox"]:not([disabled])`).waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForTimeout(300);
  if (!(await toggleOf(first).evaluate((input) => document.activeElement === input))) return 'the focus leaves the toggle of the row it changed';
  const toggleProblem = await keptProblem([first, second, third], 'a toggle');
  if (toggleProblem) return toggleProblem;

  await savePlantedHook(page, { ...first, event: 'Stop' });
  const movedRow = page.locator('.hooks-group', { has: page.locator('h3', { hasText: /^Stop$/ }) }).locator(`article.hooks-row[aria-label="${first.name}"]`);
  await movedRow.waitFor({ state: 'visible', timeout: 5000 });
  if (await rowOf(first).count() !== 1) return 'a hook whose event changed is on the page twice';
  if (await rowOf(first).locator('details.hooks-preview[open]').count() !== 1) return 'a hook whose event changed loses its open preview';
  const moveProblem = await keptProblem([second, third], 'another hook changing its event');
  if (moveProblem) return moveProblem;

  await page.evaluate(`import('/state/collections/hooks.ts').then((hooks) => {
    const { report } = hooks.hooksSnapshot();
    const planted = report.hooks.map((hook) => hook.id === ${JSON.stringify(third.id)} ? { ...hook, command: '' } : hook);
    hooks.applyHooksReport({ ...report, type: 'hooks-report', hooks: planted, requestId: undefined });
  })`);
  await toggleOf(third).click();
  const refusedLine = rowOf(third).locator('.hooks-row-status[data-tone="error"]');
  await refusedLine.waitFor({ state: 'visible', timeout: 10000 });
  await rowOf(third).locator('.hooks-row-target', { hasText: 'echo planted' }).waitFor({ state: 'visible', timeout: 10000 });
  if (!(await refusedLine.isVisible())) return 'a report takes the refused line off its row';
  if (!(await toggleOf(third).isChecked())) return 'a refused toggle leaves its box as the operator clicked it';
  const dismissNotice = page.locator('#header-error-notice').getByRole('button', { name: 'Dismiss' });
  if (await dismissNotice.isVisible()) await dismissNotice.click();
  await toggleOf(third).click();
  await page.locator(`article.hooks-row[aria-label="${third.name}"][data-state="off"] input[type="checkbox"]:not([disabled])`).waitFor({ state: 'visible', timeout: 10000 });
  if (await rowOf(third).locator('.hooks-row-status').isVisible()) return 'the refused line stays after a save that went through';

  await filter.fill('');
  await rowOf(second).locator('button[data-action="delete-hook"]').click();
  await page.locator('dialog.dialog [data-action="confirm-dialog"]').click();
  await rowOf(second).waitFor({ state: 'detached', timeout: 10000 });
  const deleteProblem = await keptProblem([third], 'the delete of another hook');
  if (deleteProblem) return deleteProblem;
  for (const hook of [first, third]) {
    await page.evaluate(`import('/state/actions/delete-hook.ts').then((action) => action.default(${JSON.stringify({ id: hook.id, name: hook.name })}))`);
    await rowOf(hook).waitFor({ state: 'detached', timeout: 10000 });
  }
  return null;
}

async function draftReplacementProblem(page: Page, row: Locator): Promise<string | null> {
  const editor = page.locator('.hooks-editor');
  const nameField = editor.locator('input[placeholder="Lint after edits"]');
  const cancelButton = editor.locator('button[data-action="cancel-hook-edit"]');
  const templateChips = editor.locator('.hooks-templates button');
  const dialog = page.locator('dialog.dialog');
  const isAsked = () => dialog.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false);
  const discard = async (): Promise<void> => {
    await dialog.locator('[data-action="confirm-dialog"]').click();
    await dialog.waitFor({ state: 'detached', timeout: 10000 });
  };
  const typedName = 'typed and not saved';
  const replacements = {
    Edit: row.locator('button[data-action="edit-hook"]'),
    Duplicate: row.locator('button[data-action="duplicate-hook"]'),
    'a template chip': templateChips.first(),
  };
  for (const [replacementName, replacementButton] of Object.entries(replacements)) {
    await page.locator('.hooks-panel [data-action="new-hook"]').click();
    await nameField.fill(typedName);
    await replacementButton.click();
    if (!(await isAsked())) return `${replacementName} replaces a typed hook without asking (the name is now "${await nameField.inputValue()}")`;
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 10000 });
    if (await nameField.inputValue() !== typedName) return `Escape in the question ${replacementName} asks loses the typed hook`;
    await replacementButton.click();
    await discard();
    if (await nameField.inputValue() === typedName) return `Discard for ${replacementName} keeps the typed hook`;
    const isNameFocused = await nameField.evaluate((field) => document.activeElement === field);
    if (!isNameFocused) return `Discard for ${replacementName} leaves the focus outside the name field`;
    await cancelButton.click();
    if (await isAsked()) return `Cancel asks about the hook ${replacementName} opened, which nobody touched`;
    await editor.waitFor({ state: 'detached', timeout: 10000 });
  }
  await page.locator('.hooks-panel [data-action="new-hook"]').click();
  await templateChips.first().click();
  await templateChips.last().click();
  if (await isAsked()) return 'a template after a template asks with nothing typed';
  await editor.locator('textarea.hooks-command').fill('typed and hidden');
  await editor.locator('input[type="radio"][value="http"]').check();
  await cancelButton.click();
  if (!(await isAsked())) return 'Cancel drops a command that was typed and then hidden by Type';
  await discard();
  await editor.waitFor({ state: 'detached', timeout: 10000 });
  return null;
}

async function leaveAndReturn(page: Page, whileAway: () => Promise<void> = async () => {}): Promise<void> {
  const isPhone = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  if (isPhone) {
    await page.locator('button.phone-nav-item').first().click();
    await page.locator('.hooks-panel').waitFor({ state: 'hidden', timeout: 5000 });
    await whileAway();
    await page.locator(PHONE_MORE_SELECTOR).first().click();
    await page.locator(PHONE_SETTINGS_MENU_SELECTOR).first().click();
  }
  if (!isPhone) {
    await page.locator(DESKTOP_SETTINGS_TAB_SELECTOR, { hasText: /^Packs$/ }).first().click();
    await page.locator('.hooks-panel').waitFor({ state: 'hidden', timeout: 5000 });
    await whileAway();
    await page.locator(DESKTOP_SETTINGS_TAB_SELECTOR, { hasText: /^Settings$/ }).first().click();
  }
  await page.locator('.hooks-panel').waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForTimeout(300);
}

async function reconnect(page: Page): Promise<void> {
  const reopenedSocket = page.waitForEvent('websocket', { predicate: (socket) => new URL(socket.url()).pathname.endsWith('/control'), timeout: 10000 });
  await page.evaluate(`import('/control-ws.ts').then((control) => control.replaceControlSocket())`);
  await (await reopenedSocket).waitForEvent('framereceived', { predicate: ({ payload }) => String(payload).includes('"type":"snapshot"'), timeout: 10000 });
}

async function reconnectProblem(page: Page, suffix: string): Promise<string | null> {
  const outdatedRow = page.locator(`article.hooks-row[aria-label="Planted outdated ${suffix}"]`);
  await page.evaluate(`import('/state/collections/hooks.ts').then((hooks) => {
    const { report } = hooks.hooksSnapshot();
    const outdatedHook = { id: 'outdated-${suffix}', name: 'Planted outdated ${suffix}', event: 'Stop', type: 'command', command: 'echo outdated', enabled: true };
    hooks.applyHooksReport({ ...report, type: 'hooks-report', hooks: [...report.hooks, outdatedHook], requestId: undefined });
  })`);
  await outdatedRow.waitFor({ state: 'visible', timeout: 5000 });
  await leaveAndReturn(page);
  if (await outdatedRow.count() !== 1) return 'a view switch with no reconnect asks for the hooks again';
  await leaveAndReturn(page, () => reconnect(page));
  const isRefreshed = await outdatedRow.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false);
  return isRefreshed ? null : 'the hooks page keeps an outdated hook after a reconnect';
}

async function editorProblem(page: Page, suffix: string): Promise<string | null> {
  const newHook = page.locator('.hooks-panel [data-action="new-hook"]');
  const editor = page.locator('.hooks-editor');
  const nameField = editor.locator('input[placeholder="Lint after edits"]');
  const command = editor.locator('textarea.hooks-command');
  const dialog = page.locator('dialog.dialog');
  const hasFocus = (field: Locator): Promise<boolean> => field.evaluate((element) => document.activeElement === element);
  const isAsked = () => dialog.waitFor({ state: 'visible', timeout: 1000 }).then(() => true, () => false);

  await newHook.click();
  if (!(await hasFocus(nameField))) return 'New hook leaves the focus outside the name field';
  await nameField.fill('put back');
  await nameField.fill('');
  await page.keyboard.press('Escape');
  if (await isAsked()) return 'Escape asks about text that was put back';
  await editor.waitFor({ state: 'detached', timeout: 5000 });
  if (!(await hasFocus(newHook))) return 'Escape leaves the focus outside New hook';

  await newHook.click();
  await nameField.fill('typed');
  await page.keyboard.press('Escape');
  if (!(await isAsked())) return 'Escape in the editor drops a typed hook without asking';
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: 10000 });

  const everyProject = editor.locator('.hooks-projects input[type="checkbox"]').first();
  if (await everyProject.count() > 0) {
    await everyProject.click();
    if (!(await everyProject.isChecked())) return 'All projects can be turned off with no project picked';
  }
  const eventSelect = editor.locator('select');
  const matcher = editor.locator('.ui-field', { hasText: /^Matcher/ }).locator('input');
  await eventSelect.selectOption('PostToolUse');
  await matcher.fill('Bash');
  await eventSelect.selectOption('Stop');
  if (!(await matcher.isDisabled()) || await matcher.inputValue() !== '') return 'an event with no matcher keeps the typed matcher';
  await nameField.focus();

  await nameField.evaluate((input) => { input.dataset.harnessKept = 'yes'; });
  const pushed: PlantedHook = { name: `Planted viewer ${suffix}`, event: 'Stop', type: 'command', command: 'echo viewer', enabled: true };
  pushed.id = await savePlantedHook(page, pushed);
  await page.locator(`article.hooks-row[aria-label="${pushed.name}"]`).waitFor({ state: 'visible', timeout: 5000 });
  if (await nameField.getAttribute('data-harness-kept') !== 'yes') return 'a hook from another viewer rebuilds the form';
  if (await nameField.inputValue() !== 'typed') return 'a hook from another viewer changes the form';
  if (!(await hasFocus(nameField))) return 'a hook from another viewer takes the focus out of the form';

  await leaveAndReturn(page);
  if (await nameField.inputValue() !== 'typed') return 'a view switch loses the draft';
  if (!(await hasFocus(nameField))) return 'a view switch loses the focus in the form';
  await page.evaluate(`import('/state/collections/hooks.ts').then((hooks) => hooks.applyHooksReport({ type: 'hooks-report', error: 'planted hooks error', hooks: [], builtinByAgent: [], agentNotes: [], events: [], projects: [] }))`);
  await editor.waitFor({ state: 'detached', timeout: 5000 });
  await page.evaluate(`import('/state/collections/hooks.ts').then((hooks) => hooks.requestHooksReport({ force: true }))`);
  await editor.waitFor({ state: 'visible', timeout: 5000 });
  if (await nameField.inputValue() !== 'typed') return 'the unavailable line loses the draft';

  await command.fill('echo kept');
  await nameField.fill('n'.repeat(65));
  await page.keyboard.press('Control+Enter');
  const status = editor.locator('.hooks-editor-status[data-tone="error"]');
  await status.waitFor({ state: 'visible', timeout: 10000 });
  if (await command.inputValue() !== 'echo kept' || await nameField.inputValue() !== 'n'.repeat(65)) return 'a refused save loses the typed text';
  if (await editor.locator('button[data-action="save-hook"]').isDisabled()) return 'a refused save leaves the save button disabled';
  const dismissNotice = page.locator('#header-error-notice').getByRole('button', { name: 'Dismiss' });
  if (await dismissNotice.isVisible()) await dismissNotice.click();
  const savedName = `Planted saved ${suffix}`;
  await nameField.fill(savedName);
  await page.keyboard.press('Control+Enter');
  await editor.waitFor({ state: 'detached', timeout: 10000 });
  if (!(await hasFocus(newHook))) return 'a save leaves the focus outside New hook';

  const hiddenName = `Planted hidden ${suffix}`;
  await newHook.click();
  await nameField.fill(hiddenName);
  await command.fill('echo hidden');
  await page.evaluate(`import('/state/collections/hooks.ts').then((hooks) => {
    document.querySelector('.hooks-editor button[data-action="save-hook"]').click();
    hooks.applyHooksReport({ type: 'hooks-report', error: 'planted hooks error', hooks: [], builtinByAgent: [], agentNotes: [], events: [], projects: [] });
  })`);
  await page.locator(`article.hooks-row[aria-label="${hiddenName}"]`).waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForTimeout(300);
  if (await editor.count() > 0) return 'a save under the unavailable line leaves the editor open';
  if (!(await hasFocus(newHook))) return 'a save under the unavailable line leaves the focus outside New hook';

  for (const name of [pushed.name, savedName, hiddenName]) {
    const row = page.locator(`article.hooks-row[aria-label="${name}"]`);
    await row.locator('button[data-action="delete-hook"]').click();
    await dialog.locator('[data-action="confirm-dialog"]').click();
    await row.waitFor({ state: 'detached', timeout: 10000 });
    await dialog.waitFor({ state: 'detached', timeout: 10000 });
  }
  return null;
}

export async function verifyHooks(page: Page): Promise<HooksCheckResult> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const createdName = `Harness lint hook ${suffix}`;
  const editedName = `Harness lint hook edited ${suffix}`;
  try {
    await openHooksPage(page);
    const unavailableProblem = await unavailableLineProblem(page);
    if (unavailableProblem) return { ok: false, detail: unavailableProblem };
    await openAndMarkReadOnlySections(page);

    await page.locator('.hooks-panel [data-action="new-hook"]').click();
    const editor = page.locator('.hooks-editor');
    await editor.waitFor({ state: 'visible', timeout: 10000 });

    await editor.locator('input[placeholder="Lint after edits"]').fill(createdName);
    await editor.locator('textarea.hooks-command').fill('echo harness-ok');
    await editor.locator('button[data-action="save-hook"]').click();

    await editor.waitFor({ state: 'detached', timeout: 10000 });
    const createdRow = page.locator(`article.hooks-row[aria-label="${createdName}"]`);
    await createdRow.waitFor({ state: 'visible', timeout: 10000 });

    const sectionsProblem = await readOnlySectionsProblem(page);
    if (sectionsProblem) return { ok: false, detail: sectionsProblem };

    const ownProblem = await ownHooksProblem(page, suffix);
    if (ownProblem) return { ok: false, detail: ownProblem };

    const formProblem = await editorProblem(page, suffix);
    if (formProblem) return { ok: false, detail: formProblem };

    const replacementProblem = await draftReplacementProblem(page, createdRow);
    if (replacementProblem) return { ok: false, detail: replacementProblem };

    const toggleInput = createdRow.locator(`input[type="checkbox"][aria-label="${createdName} enabled"]`);
    await toggleInput.uncheck();
    const offRowEditButton = page.locator(`article.hooks-row[aria-label="${createdName}"][data-state="off"] button[data-action="edit-hook"]:not([disabled])`);
    await offRowEditButton.waitFor({ state: 'visible', timeout: 10000 });
    const toggleError = await headerErrorText(page);
    if (toggleError) return { ok: false, detail: `unexpected error after toggle: ${toggleError}` };

    await offRowEditButton.click();
    await editor.waitFor({ state: 'visible', timeout: 10000 });
    await editor.locator('input[placeholder="Lint after edits"]').fill(editedName);
    await editor.locator('button[data-action="save-hook"]').click();

    await editor.waitFor({ state: 'detached', timeout: 10000 });
    const editedRow = page.locator(`article.hooks-row[aria-label="${editedName}"]`);
    await editedRow.waitFor({ state: 'visible', timeout: 10000 });

    await editedRow.locator('button[data-action="delete-hook"]').click();
    const confirmButton = page.locator('dialog.dialog [data-action="confirm-dialog"]');
    await confirmButton.waitFor({ state: 'visible', timeout: 10000 });
    await confirmButton.click();

    await editedRow.waitFor({ state: 'detached', timeout: 10000 });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await openHooksPage(page);
    const deleteError = await headerErrorText(page);
    if (deleteError) return { ok: false, detail: `unexpected error after delete: ${deleteError}` };
    const remainingCount = await page.locator(`article.hooks-row[aria-label="${editedName}"]`).count();
    if (remainingCount !== 0) {
      return { ok: false, detail: `deleted hook "${editedName}" reappeared after reload` };
    }

    const outdatedProblem = await reconnectProblem(page, suffix);
    if (outdatedProblem) return { ok: false, detail: outdatedProblem };

    return {
      ok: true,
      detail: 'hooks page loaded, created, toggled, edited, and deleted a hook with server persistence verified across reload',
    };
  } catch (caughtError) {
    const message = caughtError instanceof Error ? caughtError.message : String(caughtError);
    return { ok: false, detail: message };
  }
}
