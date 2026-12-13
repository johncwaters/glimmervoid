import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import { verifyComboboxArrows, verifyListThemes, verifyTabStaysInside } from './combobox-checks.ts';
import type { ControlFaultController } from './continuity.ts';
import { expectNoLateShift } from './layout-shift.ts';
import { doesFocusSettleOn, startMenuRecord } from './menu-record.ts';
import { showView } from './show-view.ts';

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
const STARTING_TEXT = 'Starting the session';
const LAUNCHER_LABEL = 'Harness launcher';
const HARNESS_LAUNCHER = { pack: 'harness-pack', id: 'harness-launcher', label: LAUNCHER_LABEL, agent: 'claude-code', model: null, effort: null, project: 'scan-alpha', disabledReason: null };
const ACCOUNT_MENU_TIMEOUT_MS = 1_000;
const MENU_ACCOUNT_IDS = ['harness-one', 'harness-two', 'harness-three', 'harness-four', 'harness-five'];
const PACKS_COLLECTION_URL = '/state/collections/packs.ts';
const DEFINE_COLLECTION_URL = '/state/define-collection.ts';

interface PickedSetup {
  wordText: string;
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

const WORD_SLOTS = ['agent', 'account', 'model', 'project'] as const;

function word(dialog: Locator, index: number): Locator {
  return dialog.locator(`.add-session-word[data-slot="${WORD_SLOTS[index]}"]`);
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

async function pickClaudeCodeWhenAsked(dialog: Locator): Promise<void> {
  const pick = dialog.locator('#add-session-pick');
  await pick.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  if (await pick.getAttribute('data-slot') !== 'agent') return;
  await pick.locator('[role="option"]', { hasText: 'Claude Code' }).click({ timeout: DIALOG_TIMEOUT_MS });
  await dialog.locator('#add-session-pick:not([data-slot="agent"])').waitFor({ state: 'attached', timeout: DIALOG_TIMEOUT_MS });
}

async function closePicker(dialog: Locator): Promise<void> {
  if (await dialog.count() === 0) return;
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
}

async function verifyAgentListboxKeys(page: Page, dialog: Locator): Promise<void> {
  const pick = dialog.locator('#add-session-pick');
  assert.equal(await pick.getAttribute('data-slot'), 'agent', 'the picker opens on the agent slot');
  const isPhoneLayout = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  const focusHome = isPhoneLayout ? dialog : pick;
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
  await dialog.locator('#add-session-pick:not([data-slot="agent"])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await pick.getAttribute('data-slot'), 'project', 'picking an agent with a remembered model goes on to the project slot');
  await expectFocusInside(focusHome, 'focus moves into the next slot after the agent pick (stays in the dialog on phone)');
}

async function verifyAgentPress(page: Page, dialog: Locator, faults: ControlFaultController): Promise<void> {
  const pick = dialog.locator('#add-session-pick');
  await word(dialog, 0).click();
  await dialog.locator('#add-session-pick[data-slot="agent"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const claudeCodeRow = pick.locator('[role="option"]', { hasText: 'Claude Code' });
  await claudeCodeRow.hover({ timeout: DIALOG_TIMEOUT_MS });
  const pressFrames = await framesSentDuring(faults, async () => {
    await page.mouse.down();
    await new Promise((resolve) => setTimeout(resolve, PRESS_HOLD_MS));
    const slotWhilePressed = await pick.getAttribute('data-slot');
    await page.mouse.up();
    assert.equal(slotWhilePressed, 'agent', 'pressing an agent row keeps its list under the pointer until the press ends');
    await dialog.locator('#add-session-pick:not([data-slot="agent"])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  });
  assert.equal(pressFrames.includes('add-session'), false, 'a click on an agent row starts no session');
  await word(dialog, 0).click();
  await dialog.locator('#add-session-pick[data-slot="agent"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await claudeCodeRow.focus();
  for (const _repeat of [0, 1, 2]) await page.keyboard.down('Space');
  await page.keyboard.up('Space');
  await dialog.locator('#add-session-pick:not([data-slot="agent"])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await dialog.getByRole('combobox', { name: FIND_PROJECT_NAME }).inputValue(), '', 'Space held on an agent row types nothing into the find field that opens next');
}

async function verifyPressOutlastsReply(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  const pick = dialog.locator('#add-session-pick');
  await closePicker(dialog);
  faults.setRequestTypeReplyDelayMs('list-start-picks', HELD_REPLY_MS);
  faults.startCountingClientFrames();
  await openPicker(page, trigger, dialog);
  await pick.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  if (await pick.getAttribute('data-slot') !== 'agent') await word(dialog, 0).click();
  await pick.locator('[role="option"]', { hasText: 'Claude Code' }).hover({ timeout: DIALOG_TIMEOUT_MS });
  await page.mouse.down();
  await new Promise((resolve) => setTimeout(resolve, HELD_REPLY_MS + NO_FRAME_WAIT_MS));
  await page.mouse.up();
  assert.ok(faults.stopCountingClientFrames().includes('list-start-picks'), 'the reply held through the press answers a request the dialog sent');
  faults.setRequestTypeReplyDelayMs('list-start-picks', 0);
  await dialog.locator('#add-session-pick:not([data-slot="agent"])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function verifyAgentPickCarriesNothingOver(page: Page, dialog: Locator, faults: ControlFaultController): Promise<void> {
  const claudeCodeRow = dialog.locator('#add-session-pick [role="option"]', { hasText: 'Claude Code' });
  const projectWordText = await word(dialog, 3).textContent();
  const pickTwiceBy: Record<string, () => Promise<void>> = {
    'double-clicking an agent row': () => claudeCodeRow.dblclick({ delay: 40 }),
    'holding Enter on an agent row': async () => {
      await claudeCodeRow.focus();
      for (const _repeat of [0, 1, 2]) await page.keyboard.down('Enter');
      await page.keyboard.up('Enter');
    },
  };
  for (const [actionName, pickTwice] of Object.entries(pickTwiceBy)) {
    await word(dialog, 0).click();
    await dialog.locator('#add-session-pick[data-slot="agent"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
    const frames = await framesSentDuring(faults, pickTwice);
    assert.equal(frames.includes('add-session'), false, `${actionName} starts no session`);
    assert.equal(await word(dialog, 3).textContent(), projectWordText, `${actionName} picks no project`);
  }
}

async function verifyEffortStep(page: Page, dialog: Locator): Promise<PickedSetup> {
  const pick = dialog.locator('#add-session-pick');
  await word(dialog, 2).click();
  await dialog.locator('#add-session-pick[data-slot="model"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const modelKeys = await pick.locator('[role="option"][data-key^="native:"]').evaluateAll((options) => options.map((option) => option.getAttribute('data-key') ?? ''));
  let effortModelKey: string | null = null;
  for (const modelKey of modelKeys) {
    if (await pick.getAttribute('data-slot') !== 'model') {
      await word(dialog, 2).click();
      await dialog.locator('#add-session-pick[data-slot="model"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
    }
    await pick.locator(`[role="option"][data-key="${modelKey}"]`).click();
    await dialog.locator('#add-session-pick:not([data-slot="model"])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
    if (await pick.getAttribute('data-slot') === 'effort') {
      effortModelKey = modelKey;
      break;
    }
  }
  assert.ok(effortModelKey, `one listed model opens an effort step (${modelKeys.join(', ')})`);
  const backRow = pick.locator('.add-session-row-back');
  assert.equal((await backRow.textContent())?.trim(), 'All models', 'the effort step has an All models back row');
  await backRow.click();
  await dialog.locator('#add-session-pick[data-slot="model"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const wordBeforeDoubleClick = await word(dialog, 2).textContent();
  await pick.locator(`[role="option"][data-key="${effortModelKey}"]`).click();
  await dialog.locator('#add-session-pick[data-slot="effort"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await pick.locator('[role="option"]').last().scrollIntoViewIfNeeded();
  const lastEffortBox = await pick.locator('[role="option"]').last().boundingBox();
  assert.ok(lastEffortBox, 'the effort step lists an effort');
  await page.mouse.move(lastEffortBox.x + lastEffortBox.width / 2, lastEffortBox.y + lastEffortBox.height / 2);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  assert.equal(await pick.getAttribute('data-slot'), 'effort', 'the second click of a double-click on a model leaves the effort step open');
  assert.equal(await word(dialog, 2).textContent(), wordBeforeDoubleClick, 'double-clicking a model picks no effort');
  await backRow.click();
  await dialog.locator('#add-session-pick[data-slot="model"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await pick.locator(`[role="option"][data-key="${effortModelKey}"]`).click();
  await dialog.locator('#add-session-pick[data-slot="effort"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const effortRow = pick.locator('[role="option"]:not(.add-session-row-back)').last();
  const effortName = ((await effortRow.locator('.add-session-row-name').textContent()) ?? '').trim();
  await effortRow.click();
  await dialog.locator('#add-session-pick:not([data-slot="effort"])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const modelWordText = ((await word(dialog, 2).textContent()) ?? '').trim();
  assert.ok(modelWordText.endsWith(` ${effortName}`), `the model word names the picked effort (${modelWordText}, effort ${effortName})`);
  return { wordText: modelWordText, modelId: effortModelKey.slice('native:'.length), effort: effortName };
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
  const pick = dialog.locator('#add-session-pick');
  const signInHint = dialog.locator('#add-session-sign-in');
  const startRequests: Record<string, unknown>[] = [];
  faults.stubRequestReply('add-session', (frame) => {
    startRequests.push(frame);
    return { reply: { type: 'error', message: REFUSED_TEXT } };
  });
  await word(dialog, 1).click();
  await dialog.locator('#add-session-pick[data-slot="account"]').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const signedOutRow = pick.locator('[role="option"]', { hasText: SIGNED_OUT_ACCOUNT_LABEL });
  await signedOutRow.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(((await signedOutRow.locator('.add-session-row-meta').textContent()) ?? '').trim(), 'signed out', 'a signed-out account row says so');
  await signedOutRow.click();
  await signInHint.waitFor({ state: 'visible', timeout: DIALOG_TIMEOUT_MS });
  await word(dialog, 3).click();
  await pick.locator('[role="option"]', { hasText: 'scan-alpha' }).first().click({ timeout: DIALOG_TIMEOUT_MS });
  const startButton = dialog.getByRole('button', { name: 'Start session' });
  await expectFocusInside(startButton, 'clicking a project moves the focus to Start session');
  await new Promise((resolve) => setTimeout(resolve, NO_FRAME_WAIT_MS));
  assert.deepEqual(startRequests, [], 'clicking a project starts nothing');
  assert.equal(await pick.getAttribute('data-slot'), 'project', 'clicking a project leaves the project list open');
  await word(dialog, 0).click();
  await pick.locator('[role="option"]', { hasText: 'Claude Code' }).click({ timeout: DIALOG_TIMEOUT_MS });
  await expectFocusInside(startButton, 'picking an agent with a project picked moves the focus to Start session');
  await new Promise((resolve) => setTimeout(resolve, NO_FRAME_WAIT_MS));
  assert.deepEqual(startRequests, [], 'picking an agent with a project picked starts nothing');
  await startButton.click();
  await dialog.getByText(REFUSED_TEXT).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.deepEqual(
    startRequests.map(({ agent, accountId, setup }) => ({ agent, accountId, setup })),
    [{ agent: 'claude-code', accountId: SIGNED_OUT_ACCOUNT_ID, setup: { agent: 'claude-code', model: pickedSetup.modelId, options: [{ id: 'effort', value: pickedSetup.effort }] } }],
    'Start session starts with the picked agent, account, model and effort',
  );
  await word(dialog, 1).click();
  await pick.locator('[role="option"]').first().click();
  await signInHint.waitFor({ state: 'hidden', timeout: DIALOG_TIMEOUT_MS });
}

async function verifyStartPending(dialog: Locator, panel: Locator, startedBy: string): Promise<void> {
  const startStatus = dialog.locator('#add-session-actions p[role="status"]');
  await startStatus.filter({ hasText: STARTING_TEXT }).waitFor({ state: 'visible', timeout: HELD_REPLY_MS });
  assert.equal(await dialog.getByRole('button', { name: 'Start session' }).isDisabled(), true, `Start session is disabled while a start by ${startedBy} is in flight`);
  assert.equal(await panel.evaluate((element: HTMLElement) => element.inert), true, `picking is locked while a start by ${startedBy} is in flight`);
}

async function verifyProjectFindEnter(page: Page, dialog: Locator, faults: ControlFaultController): Promise<void> {
  await word(dialog, 3).click();
  const projectFind = dialog.getByRole('combobox', { name: FIND_PROJECT_NAME });
  await projectFind.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await projectFind.fill('zzzz-no-match');
  const projectWordBefore = await word(dialog, 3).textContent();
  const missFrames = await framesSentDuring(faults, async () => {
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
  });
  assert.equal(missFrames.includes('add-session'), false, 'Enter on a find with no match starts nothing');
  assert.equal(await word(dialog, 3).textContent(), projectWordBefore, 'Enter on a find with no match keeps the picked project');
  await projectFind.fill('#128');
  await dialog.locator('#add-session-pick [role="option"]', { hasText: 'Issue #128' }).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.failRequestType('open-issue-session', REFUSED_TEXT);
  const composingFrames = await framesSentDuring(faults, () => pressComposingEnter(projectFind));
  assert.equal(composingFrames.includes('open-issue-session'), false, 'Enter while an IME composes in the find field starts no issue session');
  const startButton = dialog.getByRole('button', { name: 'Start session' });
  const pickFrames = await framesSentDuring(faults, async () => {
    for (const _repeat of [0, 1, 2]) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
  });
  assert.equal(pickFrames.includes('open-issue-session'), false, 'Enter held on #128 picks the issue and starts nothing');
  assert.match((await word(dialog, 3).textContent()) ?? '', /#128$/, 'the project word names the issue');
  await expectFocusInside(startButton, 'picking an issue moves the focus to Start session');
  const issueRows = dialog.locator('#add-session-pick [role="option"]', { hasText: 'Issue #128' });
  const issueNames = await issueRows.allTextContents();
  await issueRows.last().dblclick({ delay: 40 });
  assert.deepEqual(await issueRows.allTextContents(), issueNames, 'double-clicking an issue keeps the rows where they are');
  assert.equal(await issueRows.last().getAttribute('aria-selected'), 'true', 'double-clicking an issue picks that issue');
  const issueFrames = await framesSentDuring(faults, () => startButton.press('Enter'));
  assert.equal(issueFrames.includes('open-issue-session'), true, 'Start session starts the issue session');
  await dialog.getByText(REFUSED_TEXT).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.clearFailedRequestTypes();
  await word(dialog, 3).click();
  await projectFind.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await projectFind.fill('scan-alpha');
  assert.equal(((await word(dialog, 0).textContent()) ?? '').trim(), 'Claude Code', 'the session Enter starts runs Claude Code');
  const findFrames = await framesSentDuring(faults, () => page.keyboard.press('Enter'));
  assert.equal(findFrames.includes('add-session'), false, 'Enter on a matching project only picks it');
  await expectFocusInside(startButton, 'Enter on a matching project moves the focus to Start session');
  const startFrames = await framesSentDuring(faults, () => page.keyboard.press('Enter'));
  assert.equal(startFrames.includes('add-session'), true, 'Enter on Start session starts the session');
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
}

async function sentenceWordsOf(dialog: Locator): Promise<{ model: string; firstProject: string }> {
  const projectNames = await dialog.locator('#add-session-pick[data-slot="project"] [role="option"] .add-session-row-name').allTextContents();
  return { model: ((await word(dialog, 2).textContent()) ?? '').trim(), firstProject: (projectNames[0] ?? '').trim() };
}

async function settledSentenceWords(dialog: Locator, expected: { model: string; firstProject: string }): Promise<{ model: string; firstProject: string }> {
  const deadline = Date.now() + HELD_REPLY_MS + DIALOG_TIMEOUT_MS / 4;
  let words = await sentenceWordsOf(dialog);
  while (Date.now() < deadline && (words.model !== expected.model || words.firstProject !== expected.firstProject)) {
    await new Promise((resolve) => setTimeout(resolve, HIGHLIGHT_POLL_MS));
    words = await sentenceWordsOf(dialog);
  }
  return words;
}

async function verifyRememberedPicksWhateverReplyOrder(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController, modelWordText: string): Promise<void> {
  const remembered = { model: modelWordText, firstProject: 'scan-alpha' };
  for (const heldRequestType of ['get-settings', 'list-start-picks'] as const) {
    faults.setRequestTypeReplyDelayMs(heldRequestType, HELD_REPLY_MS);
    const openFrames = await framesSentDuring(faults, () => openPicker(page, trigger, dialog));
    assert.ok(openFrames.includes(heldRequestType), `opening the picker sends ${heldRequestType}`);
    await pickClaudeCodeWhenAsked(dialog);
    const words = await settledSentenceWords(dialog, remembered);
    faults.setRequestTypeReplyDelayMs(heldRequestType, 0);
    assert.deepEqual(words, remembered, `the remembered model shows and the last started project lists first when ${heldRequestType} answers last`);
    await closePicker(dialog);
  }
}

async function verifyScanKeepsListHeight(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  const list = dialog.locator('#add-session-pick .add-session-list');
  const listHeight = () => list.evaluate((element) => element.clientHeight);
  const scanStatus = dialog.locator('.add-session-scan [role="status"]');
  const releaseScan = faults.holdReplyUntilReleased('scan-repo-roots');
  await openPicker(page, trigger, dialog);
  await list.getByRole('option').first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await scanStatus.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const heightDuringScan = await listHeight();
  releaseScan();
  await scanStatus.waitFor({ state: 'hidden', timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await listHeight(), heightDuringScan, 'the list keeps its height when the repository scan ends');
  await closePicker(dialog);
}

async function verifyOpeningNeverScrollsOverlay(page: Page, dialog: Locator, trigger: Locator): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openPicker(page, trigger, dialog);
  const overlayScrollTop = await dialog.evaluate((element) => {
    element.style.animation = 'none';
    element.getBoundingClientRect();
    element.style.animation = '';
    const [openingAnimation] = element.getAnimations();
    if (!openingAnimation || !element.parentElement) return null;
    openingAnimation.pause();
    openingAnimation.currentTime = 0;
    element.parentElement.scrollTop = 1000;
    const scrollTop = element.parentElement.scrollTop;
    openingAnimation.finish();
    return scrollTop;
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(overlayScrollTop, 0, 'the overlay has nothing to scroll while the dialog animates in');
  await closePicker(dialog);
}

async function verifyLoadErrors(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  faults.failRequestType('get-settings', SETTINGS_FAILURE_TEXT);
  await openPicker(page, trigger, dialog);
  await dialog.locator('.dialog-hint-warning', { hasText: SETTINGS_FAILURE_TEXT }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.clearFailedRequestTypes();
  faults.failRequestType('add-session', REFUSED_TEXT);
  await pickClaudeCodeWhenAsked(dialog);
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
    assert.equal(((await word(dialog, 0).textContent()) ?? '').trim(), 'Claude Code', `${refusalName} keeps the picked agent`);
    await word(dialog, 0).click();
    assert.ok(await dialog.getByRole('listbox', { name: 'Agents' }).getByRole('option').count() > 1, `${refusalName} keeps the earlier agent list`);
    await pickClaudeCodeWhenAsked(dialog);
  }
  await closePicker(dialog);
}

const ADDER_GITHUB_REPOS = ['harness/one', 'harness/two'].map((fullName) => ({ fullName, cloneUrl: `https://github.com/${fullName}`, isPrivate: false, pushedAt: null }));
const PASTED_CLONE_URL = 'https://github.com/harness/pasted';

async function verifyRepoRootsAdder(adder: Locator, faults: ControlFaultController): Promise<void> {
  const rowOf = (fullName: string) => adder.locator('.repo-roots-adder-repo', { hasText: fullName });
  const selectAll = adder.getByRole('checkbox', { name: 'Select all' });
  await rowOf('harness/one').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await adder.getByRole('checkbox', { name: 'Select harness/one' }).check();
  await adder.locator('.repo-roots-adder-select-bar', { hasText: '1 selected' }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await selectAll.evaluate((box: HTMLInputElement) => box.indeterminate), true, 'Select all is mixed while one of two repos is selected');
  await rowOf('harness/one').evaluate((row) => row.setAttribute('data-harness-kept', ''));
  await adder.getByRole('textbox', { name: 'Filter your GitHub repositories' }).fill('one');
  await rowOf('harness/two').waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
  assert.notEqual(await rowOf('harness/one').getAttribute('data-harness-kept'), null, 'filtering keeps the row that still matches');
  assert.equal(await selectAll.isChecked(), true, 'Select all is checked when every shown repo is selected');
  await selectAll.uncheck();
  assert.equal(await adder.getByRole('checkbox', { name: 'Select harness/one' }).isChecked(), false, 'unchecking Select all unchecks the shown repo');

  const folderBox = adder.getByRole('combobox', { name: 'Open a folder' });
  const sentRoots: unknown[] = [];
  faults.stubRequestReply('add-repo-roots', (frame) => {
    sentRoots.push(frame.roots);
    return { reply: { type: 'error', message: REFUSED_TEXT } };
  });
  await folderBox.fill('/tmp/harness-adder/');
  await folderBox.press('Enter');
  await adder.getByRole('alert').filter({ hasText: REFUSED_TEXT }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.deepEqual(sentRoots, [['/tmp/harness-adder']], 'Enter on a folder path with a trailing slash sends it once, without the slash');
  assert.equal(await folderBox.inputValue(), '/tmp/harness-adder/', 'a refused folder keeps the typed path');

  const urlBox = adder.getByRole('textbox', { name: 'Repository URL to clone' });
  const cloneButton = adder.locator('.repo-roots-adder-github .repo-roots-adder-row:not(.repo-roots-adder-url-progress)').first().getByRole('button', { name: 'Clone', exact: true });
  const sentSources: unknown[] = [];
  faults.stubRequestReply('start-repository-clones', (frame, nextSeq) => {
    sentSources.push(frame.sources);
    return { reply: { type: 'repository-clones-result', appliedSeq: nextSeq }, push: { type: 'repository-clones', jobs: [] } };
  });
  await urlBox.fill(PASTED_CLONE_URL);
  await cloneButton.click();
  await faults.whenRequestSettled('start-repository-clones');
  const deadline = Date.now() + HIGHLIGHT_TIMEOUT_MS;
  while (Date.now() < deadline && await urlBox.inputValue() !== '') await new Promise((resolve) => setTimeout(resolve, HIGHLIGHT_POLL_MS));
  assert.deepEqual(sentSources, [[PASTED_CLONE_URL]], 'Clone sends the pasted URL once');
  assert.equal(await urlBox.inputValue(), '', 'a started clone clears the URL');
  assert.equal(await cloneButton.isDisabled(), true, 'a started clone leaves Clone disabled');
}

async function verifyRepoRootsAdderInPicker(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  faults.stubRequestReply('scan-repo-roots', () => ({ reply: { type: 'repo-roots-scanned', directories: [], suggestions: [] } }));
  faults.stubRequestReply('github-connection', () => ({ reply: { type: 'github-connection-result', connection: { state: 'connected', login: 'harness', accounts: ['harness'], refreshTokenExpiresAtMs: 4_102_444_800_000, installUrl: 'https://github.com/apps/harness' } } }));
  faults.stubRequestReply('list-github-repos', () => ({ reply: { type: 'github-repos-listed', source: 'connection', repos: ADDER_GITHUB_REPOS } }));
  await openPicker(page, trigger, dialog);
  await pickClaudeCodeWhenAsked(dialog);
  const adder = dialog.locator('#add-session-repo-roots .repo-roots-adder');
  await adder.waitFor({ state: 'attached', timeout: DIALOG_TIMEOUT_MS });
  if (!await adder.isVisible()) await dialog.locator('.add-session-word[data-slot="project"]').click();
  await adder.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await verifyRepoRootsAdder(adder, faults);
  faults.clearStubbedReplies();
  await closePicker(dialog);
  const refusalNotice = page.locator('#header-error-notice');
  await refusalNotice.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await refusalNotice.waitFor({ state: 'hidden', timeout: DIALOG_TIMEOUT_MS });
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
    await verifyStartPending(dialog, dialog.locator('#add-session-launchers'), 'a pack launcher');
    await clickWhileInert(launcher);
  });
  assert.deepEqual(launchFrames.filter((frameType) => frameType === 'pack-launch'), ['pack-launch'], 'an idle picker launches the pack, and a second click while it is in flight launches nothing');
  await dialog.locator('#add-session-launchers:not([inert])').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  faults.setRequestTypeReplyDelayMs('pack-launch', 0);
}

async function verifyPathBoxEnter(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  await openPicker(page, trigger, dialog);
  await pickClaudeCodeWhenAsked(dialog);
  await word(dialog, 3).click();
  await dialog.locator('#add-session-pick [role="option"]', { hasText: 'Any folder' }).click({ timeout: DIALOG_TIMEOUT_MS });
  const pathBox = dialog.locator('#add-session-path');
  await pathBox.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await pathBox.fill('/tmp/harness-add-session-path');
  const composingFrames = await framesSentDuring(faults, () => pressComposingEnter(pathBox));
  assert.equal(composingFrames.includes('add-session'), false, 'Enter while an IME composes in the path box starts nothing');
  await word(dialog, 0).click();
  const agentRow = dialog.locator('#add-session-pick [role="option"]', { hasText: 'Claude Code' });
  await agentRow.focus();
  const heldFrames = await framesSentDuring(faults, async () => {
    for (const _repeat of [0, 1, 2]) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
  });
  assert.equal(heldFrames.includes('add-session'), false, 'holding Enter on an agent row with a folder filled in starts nothing');
  await expectFocusInside(pathBox, 'picking an agent with a folder filled in moves the focus to the path box');
  const startButton = dialog.getByRole('button', { name: 'Start session' });
  const startBox = await startButton.boundingBox();
  assert.ok(startBox, 'Start session is on the screen');
  const carriedFrames = await framesSentDuring(faults, async () => {
    await page.mouse.move(startBox.x + startBox.width / 2, startBox.y + startBox.height / 2);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
  });
  assert.equal(carriedFrames.includes('add-session'), false, 'the second click of a double-click that lands on Start session starts nothing');
  await setPackLaunchers(page, [HARNESS_LAUNCHER]);
  const launcher = dialog.locator('#add-session-launchers').getByRole('button', { name: LAUNCHER_LABEL, includeHidden: true });
  await launcher.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const release = faults.holdReplyUntilReleased('add-session');
  let enterFrames: string[] = [];
  await expectNoLateShift(page, 'the refusal after Enter in the path box', {
    act: async () => {
      enterFrames = await framesSentDuring(faults, async () => {
        await pathBox.press('Enter');
        await clickWhileInert(launcher);
      });
    },
    release,
    selector: '#add-session-error',
    text: REFUSED_TEXT,
  });
  assert.equal(enterFrames.includes('pack-launch'), false, 'a pack launcher starts nothing while a session start is in flight');
  assert.equal(enterFrames.includes('add-session'), true, 'Enter in the path box starts the session');
  await verifyPackLauncher(dialog, launcher, faults);
  await closePicker(dialog);
}

async function verifyModelFind(page: Page, dialog: Locator): Promise<void> {
  await word(dialog, 2).click();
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
  await openPicker(page, trigger, dialog);
  await pickClaudeCodeWhenAsked(dialog);
  await word(dialog, 3).click();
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
  assert.equal(await workspace.locator('.add-session-list-label', { hasText: 'Picked' }).count(), 1, 'the picked repo sits under a Picked label');
  await findRepository.fill('scan-beta');
  const unpickedRepos = workspace.locator('[role="option"][aria-selected="false"]:not(.add-session-row-back)');
  await unpickedRepos.first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await unpickedRepos.count(), 1, 'the find field filters the repositories to the one match');
  await unpickedRepos.first().click();
  const twoRepoFrames = await framesSentDuring(faults, () => startButton.click());
  assert.equal(twoRepoFrames.includes('add-session'), true, 'Start with two picked repos sends the request');
  await dialog.getByText(REFUSED_TEXT).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function verifyWorkspacePicks(page: Page, dialog: Locator, trigger: Locator, faults: ControlFaultController): Promise<void> {
  await openPicker(page, trigger, dialog);
  assert.equal(await word(dialog, 1).count(), 0, 'the sentence hides the account word when there are no switchable accounts');
  await word(dialog, 3).click();
  await dialog.locator('#add-session-pick [role="option"]', { hasText: 'Several repos' }).click({ timeout: DIALOG_TIMEOUT_MS });
  await pickClaudeCodeWhenAsked(dialog);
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
  await showView(page, 'settings');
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
    await verifyAgentPress(page, dialog, faults);
    await verifyAgentPickCarriesNothingOver(page, dialog, faults);
    await verifyPressOutlastsReply(page, dialog, trigger, faults);
    await verifyModelFind(page, dialog);
    const pickedSetup = await verifyEffortStep(page, dialog);
    await verifySignedOutStart(dialog, faults, pickedSetup);
    faults.clearStubbedReplies();
    faults.clearServerFrameOverrides();
    await verifyTabStaysInside(page, dialog, 'Add Session dialog');
    await verifyProjectFindEnter(page, dialog, faults);
    faults.failRequestType('add-session', REFUSED_TEXT);
    await verifyEscapeReturnsFocus(page, dialog, trigger);
    await verifyWorkspacePicks(page, dialog, trigger, faults);
    await verifyRememberedPicksWhateverReplyOrder(page, dialog, trigger, faults, pickedSetup.wordText);
    await verifyScanKeepsListHeight(page, dialog, trigger, faults);
    await verifyOpeningNeverScrollsOverlay(page, dialog, trigger);
    await verifyLoadErrors(page, dialog, trigger, faults);
    await verifyRepoRootsAdderInPicker(page, dialog, trigger, faults);
    await verifyPathBoxEnter(page, dialog, trigger, faults);
    const explainFailure = await startMenuRecord(page);
    await verifyAccountMenu(page, faults).catch(async (error: unknown) => { throw new Error(await explainFailure(error), { cause: error }); });
    return { ok: true, detail: 'slot order and focus, agent and model keys, effort step and back row, signed-out hint, start request fields, find Enter on match and miss, #128 with IME, start pending and disabled, workspace one-repo error and two-repo start, refused start, remembered picks whatever reply order, list height held through the scan, no overlay scroll while opening, settings and agent load errors, path box IME and Enter, repository adder rows, folder and URL clone, pack launcher idle and in flight, every theme, Tab inside, Escape returns focus, account menu on screen, its dialogs and leaving Settings' };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    faults.reset();
  }
}
