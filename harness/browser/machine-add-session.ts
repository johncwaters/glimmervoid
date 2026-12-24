import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import { pollFor } from './review-changes.ts';

const DIALOG_TIMEOUT_MS = 20_000;
const SETTLE_MS = 2_500;
const SHOWN_FRAME = 'iframe.remote-view-frame[data-shown="page"]';
const PICKER_FRAME = 'iframe.remote-view-frame[data-shown="picker"]';
const BOX_TOLERANCE_PX = 1;
const PROJECT_NAME = 'shop';
const FRAME_ORIGIN_PATTERN = /allow-same-origin/;
const KEYED_PATH = /\/frames\/[0-9a-f]{64}\//;

export interface AddSessionScene {
  page: Page;
  isPhone: boolean;
  machineName: string;
  shotPrefix: string;
}

export interface MachinePower {
  pause: () => void;
  resume: () => void;
  stop: () => Promise<void>;
  start: () => Promise<void>;
}

async function openHomePicker(page: Page): Promise<Locator> {
  await page.locator('[data-action="add-session"]:visible').first().click();
  const dialog = page.locator('.add-session-dialog');
  await dialog.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await dialog.getByRole('option').first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  return dialog;
}

export async function verifyPickerWithNoMachine(page: Page, shotPrefix: string): Promise<void> {
  const dialog = await openHomePicker(page);
  assert.equal(await dialog.locator('[data-slot="machine"]').count(), 0, 'with no machine linked the picker has no machine slot');
  assert.match((await dialog.locator('.add-session-sentence').textContent()) ?? '', /^Start /, 'with no machine linked the sentence starts as before');
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter(({ effect }) => effect?.getComputedTiming().iterations !== Infinity).map(({ finished }) => finished)));
  await page.screenshot({ path: `${shotPrefix}--add-session-no-machine.png` });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
}

function machineWordOf(dialog: Locator): Locator {
  return dialog.locator('.add-session-word[data-slot="machine"]');
}

async function remotePickerOf({ page, machineName }: AddSessionScene): Promise<Locator> {
  const dialog = page.frameLocator(PICKER_FRAME).locator('.add-session-dialog');
  await dialog.getByRole('option').first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.match((await dialog.locator('.add-session-sentence').textContent()) ?? '', new RegExp(`^On ${machineName}, start `), 'the picker of the other machine leads with its name');
  assert.equal(await page.locator('.add-session-dialog').count(), 0, 'the hand-over closes the home picker');
  assert.equal(await page.frameLocator(PICKER_FRAME).locator(':is(.focus-rail-host, .app-main, .phone-shell):visible').count(), 0, 'nothing of the other dashboard shows behind its picker');
  assert.equal(await page.locator('iframe.remote-view-frame').count(), 1, 'the picker shows in the one frame of its machine');
  assert.doesNotMatch((await page.locator(PICKER_FRAME).getAttribute('sandbox')) ?? 'allow-same-origin', FRAME_ORIGIN_PATTERN, 'the frame has an opaque origin');
  assert.doesNotMatch(page.url(), KEYED_PATH, 'the page address holds no frame path');
  return dialog;
}

async function handOver(scene: AddSessionScene): Promise<Locator> {
  const dialog = await openHomePicker(scene.page);
  assert.match((await dialog.locator('.add-session-sentence').textContent()) ?? '', /^On this machine, start /, 'this machine is the default');
  await machineWordOf(dialog).click();
  await dialog.getByRole('option', { name: scene.machineName }).click();
  const remoteDialog = await remotePickerOf(scene);
  await pageBehindIsKept(scene);
  return remoteDialog;
}

async function pageBehindIsKept({ page, isPhone }: AddSessionScene): Promise<void> {
  const box = await page.locator(PICKER_FRAME).boundingBox();
  const viewport = page.viewportSize();
  assert.ok(box && viewport, 'the picker of the other machine has a box');
  assert.ok(box.height < viewport.height && (isPhone || box.width < viewport.width), 'another machine never covers the whole page');
  assert.ok(await page.locator(isPhone ? '.phone-screen[data-screen="board"]' : '.focus-rail-host').isVisible(), 'the page behind the picker stays');
  assert.equal(await page.locator('.remote-view[data-picking] > .remote-view-scrim').isVisible(), true, 'the home page dims itself behind the picker');
}

async function verifySameRectangle(scene: AddSessionScene): Promise<void> {
  const { page, machineName } = scene;
  const dialog = await openHomePicker(page);
  await machineWordOf(dialog).click();
  const boxes = await dialog.evaluateHandle((element) => {
    const seen: { homeBox: DOMRect } = { homeBox: element.getBoundingClientRect() };
    const watcher = new ResizeObserver(() => { if (element.isConnected) seen.homeBox = element.getBoundingClientRect(); });
    watcher.observe(element);
    return seen;
  });
  await dialog.getByRole('option', { name: machineName }).click();
  await remotePickerOf(scene);
  const homeBox = await boxes.evaluate(({ homeBox: { x, y, width, height } }) => ({ x, y, width, height }));
  const remoteBox = await page.locator(PICKER_FRAME).boundingBox();
  assert.ok(remoteBox, 'the picker of the other machine has a box');
  for (const side of ['x', 'y', 'width', 'height'] as const) assert.ok(Math.abs(homeBox[side] - remoteBox[side]) <= BOX_TOLERANCE_PX, `the ${side} of the picker does not jump: ${homeBox[side]} then ${remoteBox[side]}`);
  await page.keyboard.press('Escape');
  await homeViewIsBack(scene);
}

async function verifyCancelReturnsToNodeSession(scene: AddSessionScene): Promise<void> {
  const { page, isPhone } = scene;
  if (isPhone) return;
  await page.locator('.focus-rail-list .remote-session button').first().click();
  const [rowId] = await remoteRowIds(page);
  await shownNodeSession(scene, rowId).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await (await handOver(scene)).getByRole('button', { name: 'Cancel' }).click();
  await shownNodeSession(scene, rowId).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await lookAway(scene);
}

async function homeViewIsBack({ page, isPhone }: AddSessionScene): Promise<void> {
  await page.locator('.remote-view:not([data-shown], [data-picking])').waitFor({ state: 'attached', timeout: DIALOG_TIMEOUT_MS });
  await page.locator(isPhone ? '.phone-screen[data-screen="board"]' : '.focus-center .session-card').first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function remoteRowIds(page: Page): Promise<string[]> {
  return page.locator('.remote-session [data-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id') ?? ''));
}

async function remoteRowCount(page: Page): Promise<number> {
  return (await remoteRowIds(page)).length;
}

function shownNodeSession({ page, isPhone }: AddSessionScene, rowId: string): Locator {
  const sessionId = rowId.slice(rowId.lastIndexOf(':') + 1);
  return page.locator(`${isPhone ? '.phone-screen[data-screen="terminal"]' : '.focus-center'} .session-card[data-link="live"][data-id="${sessionId}"]:visible`);
}

async function startedSessionIsShown(scene: AddSessionScene, idsBefore: string[]): Promise<void> {
  const rowId = await pollFor('the new session is listed', DIALOG_TIMEOUT_MS, async () => (await remoteRowIds(scene.page)).find((id) => !idsBefore.includes(id)) ?? null);
  await shownNodeSession(scene, rowId).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal((await remoteRowIds(scene.page)).length, idsBefore.length + 1, 'one session started');
  assert.equal(await scene.page.locator(`${SHOWN_FRAME}:visible`).count(), 0, 'the frame leaves once the session is there');
}

async function lookAway({ page, isPhone }: AddSessionScene): Promise<void> {
  if (isPhone) {
    await page.locator('#phone-key-board').click();
    return;
  }
  await page.locator('.focus-rail-list .session-row[data-id]:not(.remote-session *)').first().click();
}

async function pickProject(dialog: Locator): Promise<void> {
  const pick = dialog.locator('#add-session-pick');
  if (await pick.getAttribute('data-slot') === 'agent') await pick.getByRole('option', { name: 'Claude Code' }).click();
  await dialog.locator('.add-session-word[data-slot="project"]').click();
  const project = dialog.locator('#add-session-pick[data-slot="project"]').getByRole('option', { name: PROJECT_NAME }).first();
  await project.waitFor({ timeout: DIALOG_TIMEOUT_MS }).catch(async (cause: unknown) => {
    throw new Error(`the other machine lists its project, but its picker shows: ${await dialog.innerText()}`, { cause });
  });
  await project.click();
}

async function verifyCancelAndWord(scene: AddSessionScene): Promise<void> {
  const { page, isPhone, machineName, shotPrefix } = scene;
  const homeDialog = await openHomePicker(page);
  await machineWordOf(homeDialog).click();
  await homeDialog.getByRole('option', { name: machineName }).getByText('connected').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--add-session-machines.png` });
  await homeDialog.getByRole('option', { name: 'This machine' }).click();
  await homeDialog.locator('#add-session-pick').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await homeDialog.getByRole('button', { name: 'Cancel' }).click();

  const remoteDialog = await handOver(scene);
  await page.screenshot({ path: `${shotPrefix}--add-session-remote.png` });
  await remoteDialog.getByRole('button', { name: 'Cancel' }).click();
  await homeViewIsBack(scene);

  await machineWordOf(await handOver(scene)).click();
  await homeViewIsBack(scene);
  const reopened = page.locator('.add-session-dialog');
  await reopened.getByRole('option', { name: machineName }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  if (isPhone) {
    await reopened.getByRole('button', { name: 'Cancel' }).click();
    return;
  }
  await reopened.locator('[role="option"]:focus').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await (await remotePickerOf(scene)).locator(':focus').first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await page.keyboard.press('Escape');
  await homeViewIsBack(scene);
}

async function verifyStart(scene: AddSessionScene): Promise<void> {
  const idsBefore = await remoteRowIds(scene.page);
  const dialog = await handOver(scene);
  await pickProject(dialog);
  await dialog.getByRole('button', { name: 'Start session' }).click();
  await startedSessionIsShown(scene, idsBefore);
  await scene.page.screenshot({ path: `${scene.shotPrefix}--add-session-started.png` });
  await lookAway(scene);
}

async function verifyStartWhileAway(scene: AddSessionScene, power: MachinePower): Promise<void> {
  const idsBefore = await remoteRowIds(scene.page);
  power.pause();
  try {
    await groupAddButton(scene.page).click();
    await scene.page.frameLocator(SHOWN_FRAME).getByText(`Starting a session in ${PROJECT_NAME}`).waitFor({ timeout: DIALOG_TIMEOUT_MS });
    await lookAway(scene);
    assert.equal(await scene.page.locator(`${SHOWN_FRAME}:visible`).count(), 0, 'the operator looked away before the start');
  } finally {
    power.resume();
  }
  await startedSessionIsShown(scene, idsBefore);
  const focusedCardId = await scene.page.evaluate(() => document.activeElement?.closest('.session-card')?.getAttribute('data-id') ?? '');
  assert.ok(!(await remoteRowIds(scene.page)).some((rowId) => rowId.endsWith(`:${focusedCardId}`)), 'a start that arrives while the operator is elsewhere never takes the keyboard');
  await lookAway(scene);
}

async function verifyReloadWhileAway(scene: AddSessionScene, power: MachinePower): Promise<void> {
  const { page } = scene;
  const previousCount = await remoteRowCount(page);
  power.pause();
  try {
    await groupAddButton(page).click();
    await page.frameLocator(SHOWN_FRAME).getByText(`Starting a session in ${PROJECT_NAME}`).waitFor({ timeout: DIALOG_TIMEOUT_MS });
    await lookAway(scene);
    await page.frameLocator('.remote-view-frame').locator('body').evaluate(() => { setTimeout(() => location.reload(), 0); });
  } finally {
    power.resume();
  }
  await pollFor('the start sent before the reload is listed', DIALOG_TIMEOUT_MS, async () => ((await remoteRowCount(page)) === previousCount + 1 ? true : null));
  await page.waitForTimeout(SETTLE_MS);
  await homeViewIsBack(scene);
  assert.equal(await page.locator('.add-session-dialog').count(), 0, 'a frame that reloads off screen never opens Add Session');
}

async function verifyStartBeforeFrameIsReady(scene: AddSessionScene): Promise<void> {
  const { page } = scene;
  await page.reload();
  await groupAddButton(page).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  const idsBefore = await remoteRowIds(page);
  await groupAddButton(page).click();
  await lookAway(scene);
  await startedSessionIsShown(scene, idsBefore);
  await lookAway(scene);
}

function groupAddButton(page: Page): Locator {
  return page.locator(`.session-group-header[data-label="${PROJECT_NAME}"] [data-action="add-group-session"]:visible`);
}

async function verifyGroupButton(scene: AddSessionScene, power: MachinePower): Promise<void> {
  const { page, shotPrefix } = scene;
  const idsBefore = await remoteRowIds(page);
  const firstCount = idsBefore.length;
  await groupAddButton(page).click();
  await startedSessionIsShown(scene, idsBefore);
  await lookAway(scene);

  power.pause();
  try {
    await groupAddButton(page).click();
    const frame = page.frameLocator(SHOWN_FRAME);
    await frame.getByText(`Starting a session in ${PROJECT_NAME}`).waitFor({ timeout: DIALOG_TIMEOUT_MS });
    await page.screenshot({ path: `${shotPrefix}--add-session-starting.png` });
    await frame.locator('body').evaluate(() => { setTimeout(() => location.reload(), 0); });
  } finally {
    power.resume();
  }
  await remotePickerOf(scene);
  await pollFor('the start sent before the reload is listed', DIALOG_TIMEOUT_MS, async () => ((await remoteRowCount(page)) === firstCount + 2 ? true : null));
  await page.waitForTimeout(SETTLE_MS);
  assert.equal(await remoteRowCount(page), firstCount + 2, 'a frame reload never starts a second session');
  await page.frameLocator(PICKER_FRAME).getByRole('button', { name: 'Cancel' }).click();
  await homeViewIsBack(scene);
}

async function verifyMachineAway(scene: AddSessionScene, power: MachinePower): Promise<void> {
  const { page, machineName, shotPrefix } = scene;
  await power.stop();
  await page.locator('.machine-line', { hasText: /reconnecting|unreachable/i }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await groupAddButton(page).count(), 0, 'no add button while no machine of the group is connected');
  const dialog = await openHomePicker(page);
  await machineWordOf(dialog).click();
  await dialog.getByRole('option', { name: machineName }).click();
  await dialog.getByText(new RegExp(`${machineName} is (reconnecting|unreachable)`)).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.ok(await dialog.getByRole('button', { name: 'Start session' }).isDisabled(), 'nothing starts on a machine that is not connected');
  assert.deepEqual(await dialog.locator('.add-session-word:enabled').evaluateAll((words) => words.map((word) => word.getAttribute('data-slot'))), ['machine'], 'only the machine word can be pressed');
  assert.equal(await dialog.locator('.add-session-word:focus').getAttribute('data-slot'), 'machine', 'the machine word has the focus');
  await page.screenshot({ path: `${shotPrefix}--add-session-away.png` });
  await power.start();
  await (await remotePickerOf(scene)).getByRole('button', { name: 'Cancel' }).click();
  await homeViewIsBack(scene);
}

export async function verifyAddSessionOnMachine(scene: AddSessionScene, power: MachinePower): Promise<void> {
  await lookAway(scene);
  await verifySameRectangle(scene);
  await verifyCancelAndWord(scene);
  await verifyCancelReturnsToNodeSession(scene);
  await verifyStart(scene);
  await verifyStartWhileAway(scene, power);
  await verifyReloadWhileAway(scene, power);
  await verifyStartBeforeFrameIsReady(scene);
  await verifyGroupButton(scene, power);
  await verifyMachineAway(scene, power);
}
