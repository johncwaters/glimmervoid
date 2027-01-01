import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';

import { pollFor } from './review-changes.ts';
import { linkMachine, MACHINE_NAME, startMachine, stopServer, unlinkMachine } from './second-machine.ts';
import type { RunningMachine } from './second-machine.ts';

const DIALOG_TIMEOUT_MS = 20_000;
const SETTLE_MS = 2_500;
const BOX_TOLERANCE_PX = 1;
const MACHINE_PROJECT_NAME = 'shop';
const NEIGHBOR_SETTINGS = { agent: 'codex', dangerouslySkipPermissions: false };

interface MachinePickerOptions {
  page: Page;
  isPhone: boolean;
  sessionId: string;
  projectDirectory: string;
  shotPrefix: string;
}

interface Scene extends MachinePickerOptions {
  machine: RunningMachine;
}

async function openPicker({ page }: MachinePickerOptions): Promise<Locator> {
  await page.locator('[data-action="add-session"]:visible').first().click();
  const dialog = page.locator('.add-session-dialog');
  await dialog.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await dialog.getByRole('option').first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  return dialog;
}

async function shootSettled({ page, shotPrefix }: MachinePickerOptions, name: string): Promise<void> {
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter(({ effect }) => effect?.getComputedTiming().iterations !== Infinity).map(({ finished }) => finished)));
  await page.screenshot({ path: `${shotPrefix}--${name}.png` });
}

async function cancelPicker({ page }: MachinePickerOptions): Promise<void> {
  const dialog = page.locator('.add-session-dialog');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
}

async function verifyPickerWithNoMachine(options: MachinePickerOptions): Promise<void> {
  const dialog = await openPicker(options);
  assert.equal(await dialog.locator('[data-slot="machine"]').count(), 0, 'with no machine linked the picker has no machine slot');
  assert.match((await dialog.locator('.add-session-sentence').textContent()) ?? '', /^Start /, 'with no machine linked the sentence starts as before');
  await shootSettled(options, 'add-session-no-machine');
  await cancelPicker(options);
}

function machineWordOf(dialog: Locator): Locator {
  return dialog.locator('.add-session-word[data-slot="machine"]');
}

async function sentenceStartsOn(dialog: Locator, machineText: string): Promise<void> {
  await dialog.locator('.add-session-sentence', { hasText: new RegExp(`^On ${machineText}, start `) }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function chooseMachine(scene: Scene): Promise<Locator> {
  const dialog = await openPicker(scene);
  await sentenceStartsOn(dialog, 'this machine');
  await machineWordOf(dialog).click();
  await dialog.getByRole('option', { name: MACHINE_NAME }).click();
  await sentenceStartsOn(dialog, MACHINE_NAME);
  await dialog.locator('#add-session-pick').getByRole('option').first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await scene.page.locator('.add-session-dialog').count(), 1, 'one picker is drawn');
  assert.equal(await scene.page.locator('iframe').count(), 0, 'no page of the machine is framed');
  return dialog;
}

async function openProjects(dialog: Locator): Promise<Locator> {
  const pick = dialog.locator('#add-session-pick');
  if (await pick.getAttribute('data-slot') === 'agent') await pick.getByRole('option', { name: 'Claude Code' }).click();
  await dialog.locator('.add-session-word[data-slot="project"]').click();
  const projects = dialog.locator('#add-session-pick[data-slot="project"]');
  await projects.waitFor({ timeout: DIALOG_TIMEOUT_MS });
  return projects;
}

async function remoteRowIds(page: Page): Promise<string[]> {
  return page.locator('.remote-session [data-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id') ?? ''));
}

function shownCard({ page, isPhone }: MachinePickerOptions, sessionId: string): Locator {
  return page.locator(`${isPhone ? '.phone-screen[data-screen="terminal"]' : '.focus-center'} .session-card[data-id="${sessionId}"]:visible`);
}

function groupAddButton(page: Page): Locator {
  return page.locator(`.session-group-header[data-label="${MACHINE_PROJECT_NAME}"] [data-action="add-group-session"]:visible`);
}

async function lookAway({ page, isPhone, sessionId }: MachinePickerOptions): Promise<void> {
  if (isPhone) {
    await page.locator('#phone-key-board').click();
    return;
  }
  await page.locator(`.focus-rail-list .session-row[data-id="${sessionId}"]`).first().click();
}

async function oneSessionStarted(scene: Scene, idsBefore: string[]): Promise<string> {
  const rowId = await pollFor('the new session is listed', DIALOG_TIMEOUT_MS, async () => (await remoteRowIds(scene.page)).find((id) => !idsBefore.includes(id)) ?? null);
  assert.match(rowId, new RegExp(`^remote:${MACHINE_NAME}:`), 'the session runs on the machine');
  await scene.page.waitForTimeout(SETTLE_MS);
  assert.equal((await remoteRowIds(scene.page)).length, idsBefore.length + 1, 'one session started');
  return rowId.slice(rowId.lastIndexOf(':') + 1);
}

async function startedSessionIsShown(scene: Scene, idsBefore: string[]): Promise<string> {
  const sessionId = await oneSessionStarted(scene, idsBefore);
  await shownCard(scene, sessionId).and(scene.page.locator('[data-link="live"]')).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await scene.page.locator('.add-session-dialog').count(), 0, 'the picker closes once the session is there');
  return sessionId;
}

async function boxOf(element: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await element.boundingBox();
  assert.ok(box, 'the picker has a box');
  return box;
}

async function onlyHomeProjectsAreListed(dialog: Locator): Promise<void> {
  const projects = await openProjects(dialog);
  const foundProject = projects.locator('.add-session-row:not(.add-session-row-choice)');
  await dialog.locator('#add-session-repo-roots:visible').or(foundProject).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await projects.getByRole('option', { name: MACHINE_PROJECT_NAME }).count(), 0, 'this machine never lists a project of the other');
}

async function verifyChoosingMachine(scene: Scene): Promise<void> {
  const { page, isPhone } = scene;
  const homeDialog = await openPicker(scene);
  await onlyHomeProjectsAreListed(homeDialog);
  await machineWordOf(homeDialog).click();
  await homeDialog.getByRole('option', { name: MACHINE_NAME }).getByText('connected').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await shootSettled(scene, 'add-session-machines');
  const homeBox = await boxOf(homeDialog);
  await homeDialog.getByRole('option', { name: MACHINE_NAME }).click();
  await sentenceStartsOn(homeDialog, MACHINE_NAME);
  await homeDialog.locator('#add-session-pick').getByRole('option').first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  if (!isPhone) await homeDialog.locator(':focus').first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await shootSettled(scene, 'add-session-chosen');
  const chosenBox = await boxOf(homeDialog);
  for (const side of ['x', 'width'] as const) assert.ok(Math.abs(homeBox[side] - chosenBox[side]) <= BOX_TOLERANCE_PX, `the ${side} of the picker does not jump: ${homeBox[side]} then ${chosenBox[side]}`);
  const projects = await openProjects(homeDialog);
  await projects.getByRole('option', { name: MACHINE_PROJECT_NAME }).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await homeDialog.locator('#add-session-repo-roots:visible').count(), 0, 'no folder of a machine is offered as a repository folder of this one');
  await shootSettled(scene, 'add-session-machine-projects');
  await machineWordOf(homeDialog).click();
  await homeDialog.getByRole('option', { name: 'This machine' }).click();
  await sentenceStartsOn(homeDialog, 'this machine');
  await onlyHomeProjectsAreListed(homeDialog);
  await cancelPicker(scene);
  assert.equal(await page.locator('.add-session-overlay').count(), 0, 'the backdrop leaves with the picker');
}

async function verifyCancelReturns(scene: Scene): Promise<void> {
  const { page, isPhone, machine } = scene;
  await chooseMachine(scene);
  await cancelPicker(scene);
  await page.locator(isPhone ? '.phone-screen[data-screen="board"]' : `.focus-center .session-card[data-id="${scene.sessionId}"]`).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  if (isPhone) return;
  await page.locator(`.remote-session [data-id="remote:${MACHINE_NAME}:${machine.sessionId}"]:visible`).click();
  await shownCard(scene, machine.sessionId).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await chooseMachine(scene);
  await page.keyboard.press('Escape');
  await page.locator('.add-session-dialog').waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
  await shownCard(scene, machine.sessionId).and(page.locator('[data-link="live"]')).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await lookAway(scene);
}

async function pressStart(scene: Scene): Promise<void> {
  const dialog = await chooseMachine(scene);
  await (await openProjects(dialog)).getByRole('option', { name: MACHINE_PROJECT_NAME }).first().click();
  await dialog.getByRole('button', { name: 'Start session' }).click();
}

async function verifyStart(scene: Scene): Promise<void> {
  const idsBefore = await remoteRowIds(scene.page);
  await pressStart(scene);
  await startedSessionIsShown(scene, idsBefore);
  await shootSettled(scene, 'add-session-started');
  await lookAway(scene);
}

async function verifyReloadAfterStart(scene: Scene): Promise<void> {
  const { page, machine } = scene;
  const idsBefore = await remoteRowIds(page);
  const dialog = await chooseMachine(scene);
  await (await openProjects(dialog)).getByRole('option', { name: MACHINE_PROJECT_NAME }).first().click();
  machine.server.kill('SIGSTOP');
  try {
    await dialog.getByRole('button', { name: 'Start session' }).click();
    await dialog.getByText(/Starting/).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
    assert.ok(await machineWordOf(dialog).isDisabled(), 'the machine stays as chosen while a start is on its way');
    await page.reload();
  } finally {
    machine.server.kill('SIGCONT');
  }
  await groupAddButton(page).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await oneSessionStarted(scene, idsBefore);
  assert.equal(await page.locator('.add-session-dialog').count(), 0, 'a reload never reopens the picker');
  await lookAway(scene);
}

function savedProjects({ configPath }: RunningMachine): { id: string; path: string; agent?: string; dangerouslySkipPermissions?: boolean }[] {
  return JSON.parse(fs.readFileSync(configPath, 'utf8')).projects;
}

async function verifyGroupButton(scene: Scene): Promise<void> {
  const idsBefore = await remoteRowIds(scene.page);
  assert.deepEqual(idsBefore, [`remote:${MACHINE_NAME}:${scene.machine.sessionId}`], 'the group holds only the neighbor');
  await groupAddButton(scene.page).click();
  const sessionId = await startedSessionIsShown(scene, idsBefore);
  const saved = savedProjects(scene.machine).find(({ id }) => id === sessionId);
  assert.equal(saved?.path, scene.machine.projectPath, 'the session starts in the project of the neighbor');
  assert.notEqual(saved.agent, NEIGHBOR_SETTINGS.agent, 'the session starts with the default agent of the machine, not the agent of the neighbor');
  assert.notEqual(saved.dangerouslySkipPermissions, false, 'the session takes the permission default of the machine, not the choice of the neighbor');
  await lookAway(scene);
}

async function verifyMachineAway(scene: Scene): Promise<void> {
  const { page, machine } = scene;
  await stopServer(machine.server);
  await page.locator('.machine-line', { hasText: /reconnecting|unreachable/i }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.equal(await groupAddButton(page).count(), 0, 'no add button while no machine of the group is connected');
  const dialog = await openPicker(scene);
  await machineWordOf(dialog).click();
  await dialog.getByRole('option', { name: MACHINE_NAME }).click();
  await dialog.getByText(new RegExp(`${MACHINE_NAME} is (reconnecting|unreachable)`)).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.ok(await dialog.getByRole('button', { name: 'Start session' }).isDisabled(), 'nothing starts on a machine that is not connected');
  assert.deepEqual(await dialog.locator('.add-session-word:enabled').evaluateAll((words) => words.map((word) => word.getAttribute('data-slot'))), ['machine'], 'only the machine word can be pressed');
  assert.equal(await dialog.locator('.add-session-word:focus').getAttribute('data-slot'), 'machine', 'the machine word has the focus');
  await shootSettled(scene, 'add-session-away');
  machine.server = await machine.start();
  const projects = dialog.locator('#add-session-pick');
  await projects.getByRole('option').first().waitFor({ timeout: 2 * DIALOG_TIMEOUT_MS });
  await (await openProjects(dialog)).getByRole('option', { name: MACHINE_PROJECT_NAME }).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await cancelPicker(scene);
}

export { cancelPicker, DIALOG_TIMEOUT_MS, machineWordOf, openPicker, openProjects, remoteRowIds, sentenceStartsOn, shootSettled, shownCard };
export type { MachinePickerOptions };

export async function verifyMachinePicker(options: MachinePickerOptions): Promise<string> {
  const { page, isPhone, projectDirectory, shotPrefix } = options;
  const tempDirectory = path.resolve(projectDirectory, '..', '..');
  if (isPhone) await page.locator('#phone-key-board').click();
  assert.equal(await page.locator('.machine-line, .remote-session').count(), 0, 'with no machine linked nothing of the feature is drawn');
  await page.screenshot({ path: `${shotPrefix}--no-machine.png` });
  await verifyPickerWithNoMachine(options);
  const machine = await startMachine(tempDirectory, path.join(tempDirectory, `machine-${isPhone ? 'phone' : 'desktop'}`), { projectSettings: NEIGHBOR_SETTINGS });
  const scene = { ...options, machine };
  try {
    await linkMachine(machine);
    await groupAddButton(page).waitFor({ timeout: DIALOG_TIMEOUT_MS });
    await verifyChoosingMachine(scene);
    await verifyCancelReturns(scene);
    await verifyGroupButton(scene);
    await verifyStart(scene);
    await verifyReloadAfterStart(scene);
    await verifyMachineAway(scene);
  } finally {
    await unlinkMachine(machine);
    await stopServer(machine.server);
  }
  return 'the home picker listed the projects of a second backend, started one session there per press, a reload included, and each opened in the home session view';
}
