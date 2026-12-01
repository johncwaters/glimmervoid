import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import { verifyComboboxArrows, verifyListThemes, verifyTabStaysInside } from './combobox-checks.ts';
import type { ControlFaultController } from './continuity.ts';
import { expectNoLateShift } from './layout-shift.ts';
import { doesFocusSettleOn, startMenuRecord } from './menu-record.ts';

const DIALOG_TIMEOUT_MS = 20_000;
const FIND_MODEL_NAME = 'Find or type a model';
const FIND_PROJECT_NAME = 'Find a project, or #128 for an issue';
const HELD_REPLY_MS = 1_500;
const PRESS_HOLD_MS = 100;
const NO_FRAME_WAIT_MS = 600;
const SETTINGS_FAILURE_TEXT = 'Invalid get-settings payload';
const REFUSED_TEXT = 'refused by the harness';
const SIGNED_OUT_ACCOUNT_ID = 'harness-signed-out';
const SIGNED_OUT_ACCOUNT_LABEL = 'Harness Work';
const START_FRAME_TYPES = ['add-session', 'open-issue-session', 'pack-launch'];
const STARTING_TEXT = 'Starting the session';
const LAUNCHER_LABEL = 'Harness launcher';
const HARNESS_LAUNCHER = { pack: 'harness-pack', id: 'harness-launcher', label: LAUNCHER_LABEL, agent: 'claude-code', model: null, effort: null, project: 'scan-alpha', disabledReason: null };
const ACCOUNT_MENU_TIMEOUT_MS = 1_000;
const MENU_ACCOUNT_IDS = ['harness-one', 'harness-two', 'harness-three', 'harness-four', 'harness-five'];
const PACKS_COLLECTION_URL = '/state/collections/packs.ts';
const DEFINE_COLLECTION_URL = '/state/define-collection.ts';

interface PickedSetup {
  modelText: string;
  modelId: string;
  effort: string;
}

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

async function expectFocusInside(locator: Locator, message: string): Promise<void> {
  const deadline = Date.now() + HIGHLIGHT_TIMEOUT_MS;
  let isInside = false;
  while (Date.now() < deadline && !isInside) {
    isInside = await locator.evaluate((element) => element.contains(document.activeElement));
    if (!isInside) await new Promise((resolve) => setTimeout(resolve, HIGHLIGHT_POLL_MS));
  }
  assert.equal(isInside, true, message);
}

const TAB_NAMES = ['Project', 'Account', 'Model', 'Effort'] as const;
type TabName = (typeof TAB_NAMES)[number];

function tabOf(dialog: Locator, name: TabName): Locator {
  return dialog.getByRole('tab', { name: new RegExp(`^${name}`) });
}

async function tabValueOf(dialog: Locator, name: TabName): Promise<string> {
  return ((await tabOf(dialog, name).locator('.add-session-tab-value').textContent()) ?? '').trim();
}

async function openTab(dialog: Locator, name: TabName): Promise<Locator> {
  await tabOf(dialog, name).click();
  await dialog.locator(`[role="tab"][aria-selected="true"]`, { hasText: name }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  return dialog.getByRole('tabpanel');
}

async function openPlace(dialog: Locator, name: 'One' | 'Several' | 'Folder'): Promise<void> {
  await openTab(dialog, 'Project');
  await dialog.getByRole('radio', { name, exact: true }).click();
}

function agentRowOf(dialog: Locator): Locator {
  return dialog.getByRole('listbox', { name: 'Agents' }).getByRole('option', { name: 'Claude Code' });
}

async function stillnessOf(dialog: Locator): Promise<unknown> {
  return dialog.evaluate((element) => {
    const placeOf = (target: Element | undefined) => {
      const { x, y, width, height } = target?.getBoundingClientRect() ?? new DOMRect();
      return [x, y, width, height];
    };
    return {
      tabs: [...element.querySelectorAll('[role="tab"]')].map((tab) => [tab.getAttribute('aria-selected'), ...placeOf(tab)]),
      actions: [...element.querySelectorAll('#add-session-actions button')].map(placeOf),
      rows: [...element.querySelectorAll('[role="tabpanel"] [role="option"]')].map((row) => row.getAttribute('data-key')),
      dialog: placeOf(element),
    };
  });
}

async function verifyGesturesOnlyMark(page: Page, dialog: Locator, faults: ControlFaultController, row: Locator, changes: TabName | 'Agent'): Promise<void> {
  const gestures: Record<string, () => Promise<void>> = {
    click: () => row.click(),
    'double-click': () => row.dblclick({ delay: 40 }),
    'held press': async () => {
      await row.hover();
      await page.mouse.down();
      await new Promise((resolve) => setTimeout(resolve, PRESS_HOLD_MS));
      await page.mouse.up();
    },
    'held Enter': async () => {
      await row.evaluate((element: HTMLElement) => element.focus());
      for (const _repeat of [0, 1, 2]) await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
    },
  };
  const isInList = await row.evaluate((element) => element.closest('.add-session-combobox') === null);
  for (const [gestureName, gesture] of Object.entries(gestures)) {
    if (gestureName === 'held Enter' && !isInList) continue;
    const rowName = (await row.locator('.add-session-row-name').textContent()) ?? '';
    const before = { still: await stillnessOf(dialog), values: await Promise.all(TAB_NAMES.map((name) => tabValueOf(dialog, name))) };
    const frames = await framesSentDuring(faults, gesture);
    const told = `${gestureName} on ${rowName}`;
    assert.deepEqual(frames.filter((frameType) => START_FRAME_TYPES.includes(frameType)), [], `${told} starts nothing`);
    assert.deepEqual(await stillnessOf(dialog), before.still, `${told} moves no tab, row or button`);
    if (changes === 'Agent' || changes === 'Model') continue;
    const valuesAfter = await Promise.all(TAB_NAMES.map((name) => tabValueOf(dialog, name)));
    const otherValues = (values: string[]) => values.filter((_value, index) => TAB_NAMES[index] !== changes);
    assert.deepEqual(otherValues(valuesAfter), otherValues(before.values), `${told} changes no other choice`);
    if (gestureName === 'held Enter') await expectFocusInside(row, `${told} keeps the focus on the row`);
  }
}

async function framesSentDuring(faults: ControlFaultController, action: () => Promise<void>): Promise<string[]> {
  faults.startCountingClientFrames();
  await action().finally(() => new Promise((resolve) => setTimeout(resolve, NO_FRAME_WAIT_MS)));
  return faults.stopCountingClientFrames();
}

async function pressComposingEnter(field: Locator): Promise<void> {
  await field.evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
  });
}

async function openPicker(page: Page, trigger: Locator, dialog: Locator): Promise<void> {
  if (await trigger.count() === 0) await page.locator('button[data-action="back-to-board"]:visible').first().click();
  await trigger.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function pickClaudeCode(dialog: Locator): Promise<void> {
  await agentRowOf(dialog).click({ timeout: DIALOG_TIMEOUT_MS });
}

async function closePicker(dialog: Locator): Promise<void> {
  if (await dialog.count() === 0) return;
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
}

async function verifyAgentListboxKeys(page: Page, dialog: Locator): Promise<void> {
  const isPhoneLayout = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  await expectFocusInside(isPhoneLayout ? dialog : dialog.getByRole('combobox', { name: FIND_PROJECT_NAME }), 'the picker opens with focus in Find (on the dialog on phone)');
  assert.deepEqual(await Promise.all(TAB_NAMES.map((name) => tabValueOf(dialog, name))), ['none', 'none', 'none', 'none'], 'the picker opens with nothing picked');
  await dialog.getByRole('button', { name: 'Start session' }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const agentList = dialog.getByRole('listbox', { name: 'Agents' });
  const agentOptions = agentList.getByRole('option');
  await agentOptions.first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const optionKeys = await agentOptions.evaluateAll((options) => options.map((option) => option.getAttribute('data-key')));
  assert.ok(optionKeys.length >= 3, `the agent list has at least three rows, so End lands past the second (${optionKeys.join(', ')})`);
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
  await expectFocusInside(agentList, 'picking an agent keeps the focus on its row');
  assert.equal(await agentRowOf(dialog).getAttribute('aria-selected'), 'true', 'Enter picks the highlighted agent');
}

async function verifyPressOutlastsReply(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  await closePicker(dialog);
  faults.setRequestTypeReplyDelayMs('list-start-picks', HELD_REPLY_MS);
  faults.startCountingClientFrames();
  await openPicker(page, trigger, dialog);
  await agentRowOf(dialog).hover({ timeout: DIALOG_TIMEOUT_MS });
  await page.mouse.down();
  await new Promise((resolve) => setTimeout(resolve, HELD_REPLY_MS + NO_FRAME_WAIT_MS));
  await page.mouse.up();
  assert.ok(faults.stopCountingClientFrames().includes('list-start-picks'), 'the reply held through the press answers a request the dialog sent');
  faults.setRequestTypeReplyDelayMs('list-start-picks', 0);
  await dialog.locator('[role="option"][aria-selected="true"]', { hasText: 'Claude Code' }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function verifyEveryRowOnlyMarks(page: Page, dialog: Locator, faults: ControlFaultController): Promise<PickedSetup> {
  await openPlace(dialog, 'Folder');
  await dialog.locator('#add-session-path').fill('/tmp/harness-never-started');
  await verifyGesturesOnlyMark(page, dialog, faults, agentRowOf(dialog), 'Agent');
  await openPlace(dialog, 'One');
  await tabOf(dialog, 'Account').filter({ hasText: 'Personal' }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const panel = dialog.getByRole('tabpanel');
  await verifyGesturesOnlyMark(page, dialog, faults, panel.getByRole('option', { name: 'scan-alpha' }), 'Project');
  await verifyGesturesOnlyMark(page, dialog, faults, agentRowOf(dialog), 'Agent');
  await openPlace(dialog, 'Several');
  const betaRepo = panel.getByRole('option', { name: 'scan-beta' });
  await verifyGesturesOnlyMark(page, dialog, faults, betaRepo, 'Project');
  const isBetaPicked = await betaRepo.getAttribute('aria-selected');
  await betaRepo.dblclick({ delay: 40 });
  assert.equal(await betaRepo.getAttribute('aria-selected'), isBetaPicked, 'double-clicking a repo ticks and unticks that repo');
  assert.equal(await panel.getByRole('option', { name: 'scan-alpha' }).getAttribute('aria-selected'), 'false', 'double-clicking a repo touches no other repo');
  await openPlace(dialog, 'One');
  await openTab(dialog, 'Model');
  const modelKeys = await panel.locator('[role="option"][data-key^="native:"]').evaluateAll((options) => options.map((option) => option.getAttribute('data-key') ?? ''));
  let effortModelKey: string | null = null;
  for (const modelKey of modelKeys) {
    await panel.locator(`[role="option"][data-key="${modelKey}"]`).click();
    if (await tabValueOf(dialog, 'Effort') === 'none') continue;
    effortModelKey = modelKey;
    break;
  }
  assert.ok(effortModelKey, `one listed model has efforts (${modelKeys.join(', ')})`);
  await verifyGesturesOnlyMark(page, dialog, faults, panel.locator(`[role="option"][data-key="${effortModelKey}"]`), 'Model');
  const modelText = await tabValueOf(dialog, 'Model');
  await openTab(dialog, 'Effort');
  const effortRow = panel.getByRole('option').last();
  await verifyGesturesOnlyMark(page, dialog, faults, effortRow, 'Effort');
  const effort = ((await effortRow.textContent()) ?? '').trim();
  assert.equal(await tabValueOf(dialog, 'Effort'), effort, 'the Effort tab names the picked effort');
  return { modelText, modelId: effortModelKey.slice('native:'.length), effort };
}

function showSignedOutAccount(faults: ControlFaultController): void {
  const signedIn = { state: 'signed-in', reason: null, verificationUrl: null, userCode: null, needsPastedCode: false };
  faults.overrideServerFrames('agent-accounts', {
    accounts: [
      { agent: 'claude-code', accountId: null, label: 'Personal', plan: null, usedBy: [], lanes: [], isDefault: true, isPending: false, detail: null, login: signedIn },
      { agent: 'claude-code', accountId: SIGNED_OUT_ACCOUNT_ID, label: SIGNED_OUT_ACCOUNT_LABEL, plan: null, usedBy: [], lanes: [], isDefault: false, isPending: false, detail: null, login: { ...signedIn, state: 'signed-out' } },
    ],
  });
}

async function verifySignedOutStart(dialog: Locator, faults: ControlFaultController, pickedSetup: PickedSetup): Promise<void> {
  const panel = dialog.getByRole('tabpanel');
  const signInHint = dialog.locator('#add-session-sign-in');
  const startRequests: Record<string, unknown>[] = [];
  faults.stubRequestReply('add-session', (frame) => {
    startRequests.push(frame);
    return { reply: { type: 'error', message: REFUSED_TEXT } };
  });
  await openTab(dialog, 'Account');
  const signedOutRow = panel.locator('[role="option"]', { hasText: SIGNED_OUT_ACCOUNT_LABEL });
  await signedOutRow.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(((await signedOutRow.locator('.add-session-row-meta').textContent()) ?? '').trim(), 'signed out', 'a signed-out account row says so');
  await signedOutRow.click();
  await signInHint.waitFor({ state: 'visible', timeout: DIALOG_TIMEOUT_MS });
  await openPlace(dialog, 'One');
  await panel.getByRole('option', { name: 'scan-alpha' }).click({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await tabValueOf(dialog, 'Account'), SIGNED_OUT_ACCOUNT_LABEL, 'the Account tab names the picked account');
  const startButton = dialog.getByRole('button', { name: 'Start session' });
  await startButton.click();
  await dialog.getByText(REFUSED_TEXT).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.deepEqual(
    startRequests.map(({ agent, accountId, setup }) => ({ agent, accountId, setup })),
    [{ agent: 'claude-code', accountId: SIGNED_OUT_ACCOUNT_ID, setup: { agent: 'claude-code', model: pickedSetup.modelId, options: [{ id: 'effort', value: pickedSetup.effort }] } }],
    'Start session starts with the picked agent, account, model and effort',
  );
  await openTab(dialog, 'Account');
  await panel.getByRole('option').first().click();
  await signInHint.waitFor({ state: 'hidden', timeout: DIALOG_TIMEOUT_MS });
}

async function verifyStartPending(dialog: Locator, panel: Locator, startedBy: string): Promise<void> {
  const startStatus = dialog.locator('#add-session-actions p[role="status"]');
  await startStatus.filter({ hasText: STARTING_TEXT }).waitFor({ state: 'visible', timeout: HELD_REPLY_MS });
  assert.equal(await dialog.getByRole('button', { name: 'Start session' }).isDisabled(), true, `Start session is disabled while a start by ${startedBy} is in flight`);
  assert.equal(await panel.evaluate((element: HTMLElement) => element.inert), true, `picking is locked while a start by ${startedBy} is in flight`);
}

async function verifyProjectFindEnter(page: Page, dialog: Locator, faults: ControlFaultController): Promise<void> {
  await openPlace(dialog, 'One');
  const projectFind = dialog.getByRole('combobox', { name: FIND_PROJECT_NAME });
  await projectFind.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await projectFind.fill('zzzz-no-match');
  const projectWordBefore = await tabValueOf(dialog, 'Project');
  const missFrames = await framesSentDuring(faults, async () => {
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
  });
  assert.equal(missFrames.includes('add-session'), false, 'Enter on a find with no match starts nothing');
  assert.equal(await tabValueOf(dialog, 'Project'), projectWordBefore, 'Enter on a find with no match keeps the picked project');
  await projectFind.fill('#128');
  await dialog.locator('[role="tabpanel"] [role="option"]', { hasText: 'Issue #128' }).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.failRequestType('open-issue-session', REFUSED_TEXT);
  const composingFrames = await framesSentDuring(faults, () => pressComposingEnter(projectFind));
  assert.equal(composingFrames.includes('open-issue-session'), false, 'Enter while an IME composes in the find field starts no issue session');
  const startButton = dialog.getByRole('button', { name: 'Start session' });
  const pickFrames = await framesSentDuring(faults, async () => {
    for (const _repeat of [0, 1, 2]) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
  });
  assert.equal(pickFrames.includes('open-issue-session'), false, 'Enter held on #128 picks the issue and starts nothing');
  assert.match(await tabValueOf(dialog, 'Project'), /#128$/, 'the project word names the issue');
  await expectFocusInside(projectFind, 'picking an issue keeps the focus in Find');
  const issueRows = dialog.locator('[role="tabpanel"] [role="option"]', { hasText: 'Issue #128' });
  const issueNames = await issueRows.allTextContents();
  await issueRows.last().dblclick({ delay: 40 });
  assert.deepEqual(await issueRows.allTextContents(), issueNames, 'double-clicking an issue keeps the rows where they are');
  assert.equal(await issueRows.last().getAttribute('aria-selected'), 'true', 'double-clicking an issue picks that issue');
  const issueFrames = await framesSentDuring(faults, () => startButton.press('Enter'));
  assert.equal(issueFrames.includes('open-issue-session'), true, 'Start session starts the issue session');
  await dialog.getByText(REFUSED_TEXT).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const heldFrames = await framesSentDuring(faults, async () => {
    await startButton.focus();
    for (const _repeat of [0, 1, 2, 3]) {
      await page.keyboard.down('Enter');
      await new Promise((resolve) => setTimeout(resolve, PRESS_HOLD_MS));
    }
    await page.keyboard.up('Enter');
  });
  assert.deepEqual(heldFrames.filter((frameType) => frameType === 'open-issue-session'), ['open-issue-session'], 'Enter held on Start session through a refusal starts once');
  faults.clearFailedRequestTypes();
  await openPlace(dialog, 'One');
  await projectFind.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await projectFind.fill('scan-alpha');
  assert.equal(await agentRowOf(dialog).getAttribute('aria-selected'), 'true', 'the session Enter starts runs Claude Code');
  const findFrames = await framesSentDuring(faults, () => page.keyboard.press('Enter'));
  assert.equal(findFrames.includes('add-session'), false, 'Enter on a matching project only picks it');
  await expectFocusInside(projectFind, 'Enter on a matching project keeps the focus in Find');
  const startFrames = await framesSentDuring(faults, () => startButton.press('Enter'));
  assert.equal(startFrames.includes('add-session'), true, 'Enter on Start session starts the session');
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
}

async function shownPicksOf(dialog: Locator): Promise<{ model: string; firstProject: string }> {
  const projectNames = await dialog.locator('[role="tabpanel"] [role="option"] .add-session-row-name').allTextContents();
  return { model: await tabValueOf(dialog, 'Model'), firstProject: (projectNames[0] ?? '').trim() };
}

async function settledPicks(dialog: Locator, expected: { model: string; firstProject: string }): Promise<{ model: string; firstProject: string }> {
  const deadline = Date.now() + HELD_REPLY_MS + DIALOG_TIMEOUT_MS / 4;
  let words = await shownPicksOf(dialog);
  while (Date.now() < deadline && (words.model !== expected.model || words.firstProject !== expected.firstProject)) {
    await new Promise((resolve) => setTimeout(resolve, HIGHLIGHT_POLL_MS));
    words = await shownPicksOf(dialog);
  }
  return words;
}

async function verifyRememberedPicksWhateverReplyOrder(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController, rememberedModelText: string): Promise<void> {
  const remembered = { model: rememberedModelText, firstProject: 'scan-alpha' };
  for (const heldRequestType of ['get-settings', 'list-start-picks'] as const) {
    faults.setRequestTypeReplyDelayMs(heldRequestType, HELD_REPLY_MS);
    const openFrames = await framesSentDuring(faults, () => openPicker(page, trigger, dialog));
    assert.ok(openFrames.includes(heldRequestType), `opening the picker sends ${heldRequestType}`);
    await pickClaudeCode(dialog);
    const words = await settledPicks(dialog, remembered);
    faults.setRequestTypeReplyDelayMs(heldRequestType, 0);
    assert.deepEqual(words, remembered, `the remembered model shows and the last started project lists first when ${heldRequestType} answers last`);
    await closePicker(dialog);
  }
}

async function verifyLoadErrors(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  faults.failRequestType('get-settings', SETTINGS_FAILURE_TEXT);
  await openPicker(page, trigger, dialog);
  await dialog.locator('.dialog-hint-warning', { hasText: SETTINGS_FAILURE_TEXT }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.clearFailedRequestTypes();
  faults.failRequestType('add-session', REFUSED_TEXT);
  await pickClaudeCode(dialog);
  const refuseAgentListBy: Record<string, () => void> = {
    'an error reply': () => faults.failRequestType('list-agents'),
    'an agents-listed reply carrying an error': () => faults.stubRequestReply('list-agents', () => ({ reply: { type: 'agents-listed', agents: [], error: REFUSED_TEXT } })),
  };
  for (const [refusalName, refuseAgentList] of Object.entries(refuseAgentListBy)) {
    refuseAgentList();
    const reloadFrames = await framesSentDuring(faults, () => faults.dropControlSocketFor(300));
    assert.ok(reloadFrames.includes('list-agents'), 'a reconnect reloads the agent list');
    faults.clearFailedRequestTypes();
    faults.clearStubbedReplies();
    faults.failRequestType('add-session', REFUSED_TEXT);
    assert.equal(await agentRowOf(dialog).getAttribute('aria-selected'), 'true', `${refusalName} keeps the picked agent`);
    assert.ok(await dialog.getByRole('listbox', { name: 'Agents' }).getByRole('option').count() > 1, `${refusalName} keeps the earlier agent list`);
    await pickClaudeCode(dialog);
  }
  await closePicker(dialog);
}

async function verifyUnansweredLists(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  faults.stubRequestReply('scan-repo-roots', () => ({ reply: { type: 'repo-roots-scanned', directories: [], suggestions: [] } }));
  faults.setRequestTypeReplyDelayMs('list-agents', HELD_REPLY_MS);
  await openPicker(page, trigger, dialog);
  const adder = dialog.locator('#add-session-repo-roots .repo-roots-adder');
  await adder.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await openPlace(dialog, 'Folder');
  await dialog.locator('#add-session-path').fill('/tmp/harness-never-started');
  const loadingFrames = await framesSentDuring(faults, () => dialog.locator('#add-session-path').press('Enter'));
  assert.deepEqual(loadingFrames.filter((frameType) => START_FRAME_TYPES.includes(frameType)), [], 'nothing starts while the agent list is loading');
  await openPlace(dialog, 'One');
  await adder.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.setRequestTypeReplyDelayMs('list-agents', 0);
  faults.clearStubbedReplies();
  await pickClaudeCode(dialog);
  await verifyGesturesOnlyMark(page, dialog, faults, agentRowOf(dialog), 'Agent');
  await openPlace(dialog, 'Folder');
  faults.failRequestType('add-session', REFUSED_TEXT);
  const doubleClickFrames = await framesSentDuring(faults, () => dialog.getByRole('button', { name: 'Start session' }).dblclick({ delay: PRESS_HOLD_MS }));
  assert.deepEqual(doubleClickFrames.filter((frameType) => frameType === 'add-session'), ['add-session'], 'a double-click on Start session through a refusal starts once');
  await closePicker(dialog);
}

async function setPackLaunchers(page: Page, launchers: readonly Record<string, unknown>[]): Promise<void> {
  await page.evaluate(async ({ packsUrl, defineCollectionUrl, packLaunchers }) => {
    const { packsSnapshot } = await import(packsUrl);
    const { applyCollectionServerMessage } = await import(defineCollectionUrl);
    const emptyStatus = { type: 'packs-status', packs: [], sources: [], themes: [], panels: [], providers: [], warnings: [] };
    applyCollectionServerMessage('packs', JSON.parse(JSON.stringify({ ...(packsSnapshot() ?? emptyStatus), launchers: packLaunchers })));
  }, { packsUrl: PACKS_COLLECTION_URL, defineCollectionUrl: DEFINE_COLLECTION_URL, packLaunchers: launchers });
}

async function clickWhileInert(button: Locator): Promise<void> {
  await button.evaluate((element: HTMLButtonElement) => element.click());
}

async function verifyPackLauncher(dialog: Locator, launcher: Locator, faults: ControlFaultController): Promise<void> {
  faults.failRequestType('pack-launch', REFUSED_TEXT);
  faults.setRequestTypeReplyDelayMs('pack-launch', HELD_REPLY_MS);
  const launchFrames = await framesSentDuring(faults, async () => {
    await launcher.click();
    await verifyStartPending(dialog, dialog.locator('#add-session-pick'), 'a pack launcher');
    await clickWhileInert(launcher);
  });
  assert.deepEqual(launchFrames.filter((frameType) => frameType === 'pack-launch'), ['pack-launch'], 'an idle picker launches the pack, and a second click while it is in flight launches nothing');
  await dialog.locator('#add-session-pick:not([inert])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.setRequestTypeReplyDelayMs('pack-launch', 0);
}

async function verifyPlainStartPending(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  const startButton = dialog.getByRole('button', { name: 'Start session' });
  const buttons = dialog.locator('#add-session-actions button');
  const startStatus = dialog.locator('#add-session-actions p[role="status"]');
  const projectFind = dialog.getByRole('combobox', { name: FIND_PROJECT_NAME });
  const buttonBoxes = () => buttons.evaluateAll((elements) => elements.map((element) => { const { left, width, height } = element.getBoundingClientRect(); return [left, width, height].join(' '); }));
  const isFocusInside = () => dialog.evaluate((element) => element.contains(document.activeElement));
  const openProjects = async () => {
    await openPicker(page, trigger, dialog);
    await pickClaudeCode(dialog);
    await openPlace(dialog, 'One');
    await projectFind.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  };
  const pathBox = dialog.locator('#add-session-path');
  const prepareBy: Record<string, () => Promise<() => Promise<void>>> = {
    'a Start click': async () => {
      await dialog.getByRole('tabpanel').getByRole('option', { name: 'scan-alpha' }).first().click({ timeout: DIALOG_TIMEOUT_MS });
      return () => startButton.click();
    },
    'Enter in the path box': async () => {
      await openPlace(dialog, 'Folder');
      await pathBox.fill('/tmp/harness-add-session-path');
      return () => pathBox.press('Enter');
    },
  };
  const problems: string[] = [];
  for (const [startName, prepare] of Object.entries(prepareBy)) {
    await openProjects();
    const start = await prepare();
    const idleBoxes = await buttonBoxes();
    const release = faults.holdReplyUntilReleased('add-session');
    const startAndHold = async (): Promise<void> => {
      await start();
      const isBusyShown = await startStatus.filter({ hasText: STARTING_TEXT }).waitFor({ state: 'visible', timeout: DIALOG_TIMEOUT_MS / 40 }).then(() => true, () => false);
      if (!isBusyShown) problems.push(`${startName} shows no busy text`);
      if (!(await startButton.isDisabled())) problems.push(`${startName} leaves Start enabled`);
      const busyBoxes = await buttonBoxes();
      if (busyBoxes.join() !== idleBoxes.join()) problems.push(`${startName} moves the buttons: ${idleBoxes.join()} to ${busyBoxes.join()}`);
      await page.keyboard.press('Tab');
      if (!(await isFocusInside())) problems.push(`Tab while ${startName} is in flight leaves the dialog`);
    };
    await expectNoLateShift(page, `the refusal after ${startName}`, { act: startAndHold, release, selector: '#add-session-error', text: REFUSED_TEXT });
    await startStatus.waitFor({ state: 'hidden', timeout: DIALOG_TIMEOUT_MS });
    if (!(await isFocusInside())) problems.push(`the focus is adrift after ${startName} is refused`);
    await closePicker(dialog);
  }
  const headerNotice = page.locator('#header-error-notice');
  await headerNotice.locator('[data-action="dismiss-notice"]').evaluate((dismiss: HTMLElement) => dismiss.click());
  await openProjects();
  const startAgain = await prepareBy['a Start click']();
  faults.setRequestTypeReplyDelayMs('add-session', HELD_REPLY_MS);
  await startAgain();
  await page.keyboard.press('Escape');
  const isClosedByEscape = await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS / 40 }).then(() => true, () => false);
  if (!isClosedByEscape) problems.push('Escape while a start is in flight leaves the dialog open');
  await headerNotice.filter({ hasText: REFUSED_TEXT }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.setRequestTypeReplyDelayMs('add-session', 0);
  if (!(await trigger.evaluate((element) => element === document.activeElement))) problems.push('the focus is not on the Add Session button after Escape');
  assert.deepEqual(problems, []);
}

async function verifyPathBoxEnter(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  await openPicker(page, trigger, dialog);
  await pickClaudeCode(dialog);
  await openPlace(dialog, 'Folder');
  const pathBox = dialog.locator('#add-session-path');
  await pathBox.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await pathBox.fill('/tmp/harness-add-session-path');
  const composingFrames = await framesSentDuring(faults, () => pressComposingEnter(pathBox));
  assert.equal(composingFrames.includes('add-session'), false, 'Enter while an IME composes in the path box starts nothing');
  await setPackLaunchers(page, [HARNESS_LAUNCHER]);
  const launcher = dialog.locator('#add-session-launchers').getByRole('button', { name: LAUNCHER_LABEL, includeHidden: true });
  await launcher.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.setRequestTypeReplyDelayMs('add-session', HELD_REPLY_MS);
  const enterFrames = await framesSentDuring(faults, async () => {
    await pathBox.press('Enter');
    await clickWhileInert(launcher);
  });
  assert.equal(enterFrames.includes('pack-launch'), false, 'a pack launcher starts nothing while a session start is in flight');
  assert.equal(enterFrames.includes('add-session'), true, 'Enter in the path box starts the session');
  await dialog.getByText(REFUSED_TEXT).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.setRequestTypeReplyDelayMs('add-session', 0);
  await verifyPackLauncher(dialog, launcher, faults);
  await closePicker(dialog);
}

async function verifyModelFind(page: Page, dialog: Locator): Promise<void> {
  const modelPick = await openTab(dialog, 'Model');
  await verifyComboboxArrows(page, modelPick, FIND_MODEL_NAME, 'model');
  const findInput = modelPick.getByRole('combobox', { name: FIND_MODEL_NAME });
  await verifyListThemes(page, '.add-session-dialog .add-session-panel', findInput, 'Add Session model');
  const unpickedModel = modelPick.locator('[role="option"][aria-selected="false"][data-key^="native:"]').first();
  const unpickedKey = await unpickedModel.getAttribute('data-key');
  const unpickedLabel = (await unpickedModel.locator('.add-session-row-name').textContent()) ?? '';
  await findInput.fill(unpickedLabel);
  assert.equal(await findInput.inputValue(), unpickedLabel, 'the find field shows the typed query');
  await page.keyboard.press('Enter');
  assert.equal(await tabValueOf(dialog, 'Model'), unpickedLabel.trim(), `typing ${unpickedKey} and Enter with nothing highlighted picks it`);
  await expectFocusInside(findInput, 'Enter in the model find field keeps the focus there');
  await findInput.fill('');
}

async function verifyEscapeReturnsFocus(page: Page, dialog: Locator, trigger: Locator): Promise<void> {
  await openPicker(page, trigger, dialog);
  await pickClaudeCode(dialog);
  await openTab(dialog, 'Project');
  const projectFind = dialog.getByRole('combobox', { name: 'Find a project, or #128 for an issue' });
  await projectFind.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await projectFind.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await trigger.evaluate((element) => element === document.activeElement), true, 'Escape from the find field closes the dialog and returns focus to its trigger');
}

async function verifyWorkspaceStart(dialog: Locator, workspace: Locator, findRepository: Locator, faults: ControlFaultController): Promise<void> {
  await findRepository.fill('');
  const startButton = dialog.getByRole('button', { name: 'Start session' });
  const oneRepoFrames = await framesSentDuring(faults, () => startButton.click());
  assert.equal(oneRepoFrames.includes('add-session'), false, 'Start with one picked repo sends nothing');
  assert.notEqual(((await dialog.locator('#add-session-error').textContent()) ?? '').trim(), '', 'Start with one picked repo shows an error');
  await findRepository.fill('scan-beta');
  const unpickedRepos = workspace.locator('[role="option"][aria-selected="false"]');
  await unpickedRepos.first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await unpickedRepos.count(), 1, 'the find field filters the repositories to the one match');
  await unpickedRepos.first().click();
  const twoRepoFrames = await framesSentDuring(faults, () => startButton.click());
  assert.equal(twoRepoFrames.includes('add-session'), true, 'Start with two picked repos sends the request');
  await dialog.getByText(REFUSED_TEXT).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function verifyWorkspacePicks(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  await openPicker(page, trigger, dialog);
  await openPlace(dialog, 'Several');
  await pickClaudeCode(dialog);
  const workspace = dialog.getByRole('tabpanel');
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
  await verifyWorkspaceStart(dialog, workspace, findRepository, faults);
  await findRepository.focus();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await trigger.evaluate((element) => element === document.activeElement), true, 'Escape from the workspace find field closes the dialog and returns focus to its trigger');
}

async function openLowestAccountMenu(page: Page): Promise<Locator> {
  const menuButton = page.locator('.settings-accounts-card').first().locator('[data-action="agent-account-menu"]').last();
  await menuButton.evaluate((element) => element.closest('.settings-accounts-row')?.scrollIntoView({ block: 'end' }));
  await menuButton.click();
  await page.locator('.settings-accounts-menu-panel:visible').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  return menuButton;
}

async function verifySettingsKeys(page: Page, isPhoneLayout: boolean): Promise<void> {
  const searchBox = page.locator('.settings-view-search');
  const sections = page.locator('.settings-view-nav [data-settings-section]');
  const results = page.locator('.settings-view-search-results');
  await sections.first().focus();
  await page.keyboard.press('ArrowDown');
  await expectFocusInside(sections.nth(1), 'ArrowDown in the section list moves to the next section');
  await page.keyboard.press('ArrowUp');
  await expectFocusInside(sections.first(), 'ArrowUp in the section list moves back');
  await searchBox.focus();
  await page.keyboard.press('ArrowDown');
  await expectFocusInside(searchBox, 'ArrowDown leaves the focus in the settings search box');
  await page.keyboard.type('turns');
  await results.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await page.keyboard.type('/');
  assert.equal(await searchBox.inputValue(), 'turns/', 'a slash is typed into the settings search box');
  await page.keyboard.press('Escape');
  await results.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await searchBox.inputValue(), '', 'Escape clears the settings search');
  await expectFocusInside(searchBox, 'Escape keeps the focus in the settings search box');
  await page.keyboard.type('turns without progress');
  await results.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await page.keyboard.press('Enter');
  const turnsRow = page.locator('[data-setting-id="loop-guard-turns"]');
  await turnsRow.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const turnsField = turnsRow.locator('input');
  assert.deepEqual(await turnsField.evaluate((field) => ['aria-description', 'step', 'min', 'list'].map((name) => field.getAttribute(name))), ['turns', '1', '1', null], 'a number setting names its unit and its steps');
  await turnsField.fill('101');
  await turnsField.blur();
  await turnsRow.locator('.settings-view-field-error').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await turnsField.focus();
  await page.keyboard.press('Escape');
  await turnsRow.locator('.settings-view-field-error').waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
  if (isPhoneLayout) await page.locator('[data-action="back-to-settings-list"]').press('Enter');
}

async function verifyAccountMenu(page: Page, faults: ControlFaultController): Promise<void> {
  const signedIn = { state: 'signed-in', reason: null, verificationUrl: null, userCode: null, needsPastedCode: false };
  faults.overrideServerFrames('agent-accounts', {
    accounts: [null, ...MENU_ACCOUNT_IDS].map((accountId) => ({ agent: 'claude-code', accountId, label: accountId ?? 'Personal', plan: null, usedBy: [], lanes: [], isDefault: accountId === null, isPending: false, detail: null, login: signedIn })),
  });
  const isPhoneLayout = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  if (isPhoneLayout) {
    await page.locator('button.phone-nav-item[aria-expanded]').first().click();
    await page.locator('button.phone-nav-menu-item[data-screen="settings"]').first().click();
  }
  if (!isPhoneLayout) await page.locator('#tab-settings').click();
  await verifySettingsKeys(page, isPhoneLayout);
  await page.locator('[data-settings-section="machine-accounts"]').first().click();
  await page.locator('[data-action="agent-account-menu"]').nth(MENU_ACCOUNT_IDS.length - 1).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const menuButton = await openLowestAccountMenu(page);
  const isWholeMenuShown = await page.waitForFunction(() => [...document.querySelectorAll('.settings-accounts-menu-panel [role="menuitem"]')].filter((item) => item.checkVisibility()).length === 3
    && [...document.querySelectorAll('.settings-accounts-menu-panel [role="menuitem"]')].filter((item) => item.checkVisibility()).every((item) => {
      const bounds = item.getBoundingClientRect();
      const corners = [[bounds.left + 4, bounds.top + 2], [bounds.right - 4, bounds.bottom - 2]];
      return corners.every(([x, y]) => item.contains(document.elementFromPoint(x, y)));
    }), undefined, { timeout: ACCOUNT_MENU_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(isWholeMenuShown, true, 'the menu of the lowest account shows every item on the screen');
  await page.keyboard.press('Escape');
  await expectFocusInside(menuButton, 'Escape returns focus to the account menu button');
  for (const [itemName, cancelWith] of [['Rename', 'Enter'], ['Remove', 'Escape']]) {
    await menuButton.focus();
    await page.keyboard.press('Enter');
    const item = page.getByRole('menuitem', { name: itemName, exact: true });
    assert.equal(await doesFocusSettleOn(page, 'rename-account', ACCOUNT_MENU_TIMEOUT_MS), true, `opening the account menu for ${itemName} puts the focus on its first item`);
    await item.focus();
    await page.keyboard.press('Enter');
    const dialog = page.locator('dialog[open]');
    await dialog.waitFor({ timeout: ACCOUNT_MENU_TIMEOUT_MS });
    assert.equal(await dialog.count(), 1, `${itemName} by Enter leaves its dialog open`);
    const dialogName = await dialog.locator('.dialog-title').textContent();
    assert.equal(dialogName?.startsWith(`${itemName} `), true, `${itemName} by Enter opens its own dialog, not ${dialogName}`);
    await expectFocusInside(dialog, `${itemName} puts the focus in its dialog`);
    if (cancelWith === 'Enter') await dialog.getByRole('button', { name: 'Cancel' }).focus();
    await page.keyboard.press(cancelWith);
    await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
    await expectFocusInside(menuButton, `cancelling ${itemName} returns focus to the account menu button`);
  }
  await openLowestAccountMenu(page);
  if (isPhoneLayout) await page.evaluate(() => history.back());
  if (!isPhoneLayout) await page.keyboard.press('Alt+PageUp');
  const isPageFree = await page.waitForFunction(() => !document.querySelector('.settings-accounts-menu-panel')?.checkVisibility()
    && getComputedStyle(document.body).pointerEvents !== 'none', undefined, { timeout: ACCOUNT_MENU_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(isPageFree, true, 'leaving Settings with an account menu open leaves no menu and a page that takes presses');
}

export async function verifyAddSessionPicker(page: Page, faults: ControlFaultController): Promise<AddSessionPickerCheckResult> {
  const trigger = page.locator('[data-action="add-session"]:visible').first();
  const dialog = page.locator('.add-session-dialog');
  showSignedOutAccount(faults);
  await openPicker(page, trigger, dialog);
  try {
    await verifyAgentListboxKeys(page, dialog);
    await verifyPressOutlastsReply(page, dialog, trigger, faults);
    await verifyModelFind(page, dialog);
    const pickedSetup = await verifyEveryRowOnlyMarks(page, dialog, faults);
    await verifySignedOutStart(dialog, faults, pickedSetup);
    faults.clearStubbedReplies();
    faults.clearServerFrameOverrides();
    await verifyTabStaysInside(page, dialog, 'Add Session dialog');
    await verifyProjectFindEnter(page, dialog, faults);
    faults.failRequestType('add-session', REFUSED_TEXT);
    await verifyEscapeReturnsFocus(page, dialog, trigger);
    await verifyWorkspacePicks(page, dialog, trigger, faults);
    await verifyRememberedPicksWhateverReplyOrder(page, dialog, trigger, faults, pickedSetup.modelText);
    await verifyLoadErrors(page, dialog, trigger, faults);
    await verifyUnansweredLists(page, dialog, trigger, faults);
    await verifyPlainStartPending(page, dialog, trigger, faults);
    await verifyPathBoxEnter(page, dialog, trigger, faults);
    const explainFailure = await startMenuRecord(page);
    await verifyAccountMenu(page, faults).catch(async (error: unknown) => { throw new Error(await explainFailure(error), { cause: error }); });
    return { ok: true, detail: 'opening focus and empty tabs, agent and model keys, every row only marks under click, double-click, held press and held Enter, signed-out hint, start request fields, find Enter on match and miss, #128 with IME, start pending and disabled, workspace one-repo error and two-repo start, refused start, remembered picks whatever reply order, settings and agent load errors, path box IME and Enter, pack launcher idle and in flight, every theme, Tab inside, Escape returns focus, account menu on screen, its dialogs and leaving Settings' };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    faults.reset();
  }
}
