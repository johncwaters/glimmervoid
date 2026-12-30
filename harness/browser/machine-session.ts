import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page, WebSocket } from 'playwright-core';

import { pollFor } from './review-changes.ts';
import { linkMachine, MACHINE_NAME, NAMESAKE_NAME, NOTES_FILE_NAME, savedNotes, SESSION_NAME, startMachine, stopServer, unlinkMachine, worktreeFolders } from './second-machine.ts';
import type { RunningMachine } from './second-machine.ts';
import { showView } from './show-view.ts';

const VIEW_TIMEOUT_MS = 20_000;
const ACT_TIMEOUT_MS = 10_000;
const NEW_NAME = 'laptop till';
const KEYED_PATH = /\/frames\/[0-9a-f]{64}\//;
const BARS = ['.focus-rail-host', '.phone-keys', '.phone-terminal-bar', '.pane-header', '.session-page-bar', '#rail-tools'];

interface MachineSessionOptions {
  page: Page;
  sessionId: string;
  isPhone: boolean;
  projectDirectory: string;
  shotPrefix: string;
}

interface Scene extends MachineSessionOptions {
  machine: RunningMachine;
  machineSockets: WebSocket[];
}

function rowOf({ page, isPhone }: Scene, name: string): Locator {
  return page.locator(isPhone ? '.phone-board-list .remote-session button' : '.focus-rail-list .remote-session button', { hasText: name });
}

function cardOf({ page, isPhone }: MachineSessionOptions, sessionId: string): Locator {
  return page.locator(`${isPhone ? '.phone-screen[data-screen="terminal"]' : '.focus-center'} .session-card[data-id="${sessionId}"]:visible`);
}

async function showList({ page, isPhone }: MachineSessionOptions): Promise<void> {
  if (isPhone) await page.locator('#phone-key-board').click();
}

async function openHomeSession(scene: MachineSessionOptions): Promise<void> {
  await showList(scene);
  await scene.page.locator(`${scene.isPhone ? '.phone-board-list' : '.focus-rail-list'} .session-row[data-id="${scene.sessionId}"]`).first().click();
  await cardOf(scene, scene.sessionId).waitFor({ timeout: VIEW_TIMEOUT_MS });
}

async function openMachineSession(scene: Scene): Promise<Locator> {
  await showList(scene);
  await scene.page.locator(`.remote-session [data-id="remote:${MACHINE_NAME}:${scene.machine.sessionId}"]:visible`).click();
  const card = cardOf(scene, scene.machine.sessionId);
  await card.and(scene.page.locator('[data-link="live"]')).waitFor({ timeout: VIEW_TIMEOUT_MS });
  assert.equal(await scene.page.locator('iframe.remote-view-frame').count(), 0, 'no dashboard of the machine is framed');
  assert.doesNotMatch(scene.page.url(), KEYED_PATH, 'the page address holds no forwarding path');
  return card;
}

async function visibleBarCounts(page: Page): Promise<Record<string, number>> {
  const counts = await Promise.all(BARS.map(async (bar) => [bar, await page.locator(`${bar}:visible`).count()] as const));
  return Object.fromEntries(counts);
}

async function typeCommand({ page }: Scene, card: Locator, command: string): Promise<void> {
  await card.locator('textarea.xterm-helper-textarea').focus();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

async function noteIsSaved(projectPath: string, note: string): Promise<void> {
  await pollFor(`the agent on ${MACHINE_NAME} saves "${note}"`, ACT_TIMEOUT_MS, async () => ((await savedNotes(projectPath)).includes(note) ? true : null));
}

async function verifyTyping(scene: Scene, card: Locator): Promise<void> {
  const { page, isPhone, machine } = scene;
  await card.and(page.locator('[data-state="IDLE"]')).waitFor({ timeout: VIEW_TIMEOUT_MS });
  if (isPhone) await card.locator('.xterm-screen').click();
  await card.locator('textarea.xterm-helper-textarea:focus').waitFor({ state: 'attached', timeout: ACT_TIMEOUT_MS });
  await page.keyboard.type('save-note typed here');
  await page.keyboard.press('Enter');
  await noteIsSaved(machine.projectPath, 'typed here');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
  await page.evaluate(() => navigator.clipboard.writeText('save-note pasted here'));
  await page.keyboard.press('ControlOrMeta+v');
  await page.keyboard.press('Enter');
  await noteIsSaved(machine.projectPath, 'pasted here');
}

async function verifyDisplayPage(scene: Scene, card: Locator): Promise<void> {
  const { page, isPhone, machine, shotPrefix } = scene;
  for (const folder of await worktreeFolders(machine.projectPath)) {
    fs.mkdirSync(path.join(folder, 'display-page'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'display-page', 'index.html'), '<!doctype html><button id="add">Add row</button><ul id="rows"></ul><script type="module" src="./counter.js"></script>');
    fs.writeFileSync(path.join(folder, 'display-page', 'counter.js'), "document.getElementById('add').addEventListener('click', () => { const row = document.createElement('li'); row.textContent = document.referrer + document.baseURI; document.getElementById('rows').append(row); });");
  }
  await typeCommand(scene, card, 'display-page');
  if (isPhone) {
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    await showView(page, 'display');
  }
  const view = page.locator(`${isPhone ? '.phone-screen[data-screen="display"]' : '#focus-pane-display'} .display-view[aria-label="Live page"]`);
  await view.locator('.display-page-frame').waitFor({ timeout: VIEW_TIMEOUT_MS });
  const livePage = view.frameLocator('.display-page-frame');
  await livePage.getByRole('button', { name: 'Add row' }).click({ timeout: VIEW_TIMEOUT_MS });
  await page.waitForTimeout(2_500);
  await livePage.getByRole('listitem').first().waitFor({ timeout: ACT_TIMEOUT_MS });
  const addressesSeenByPage = (await livePage.getByRole('listitem').first().textContent()) ?? '';
  const forwardingSecrets = scene.machineSockets.map((socket) => new URL(socket.url()).pathname.split('/')[2]);
  assert.ok(addressesSeenByPage !== '' && forwardingSecrets.every((secret) => !addressesSeenByPage.includes(secret)), 'the page never learns the forwarding path of the session');
  assert.doesNotMatch((await view.locator('.display-page-frame').getAttribute('sandbox')) ?? 'allow-same-origin', /allow-same-origin/, 'the page of another machine has an opaque origin');
  await page.screenshot({ path: `${shotPrefix}--display.png` });
  if (isPhone) await showView(page, 'terminal');
}

async function verifySecretRequest(scene: Scene, card: Locator): Promise<void> {
  const { page, isPhone, machine, shotPrefix } = scene;
  await typeCommand(scene, card, 'need-secret');
  if (isPhone) {
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    await showView(page, 'display');
  }
  const request = page.locator(`${isPhone ? '.phone-screen[data-screen="display"]' : '#focus-pane-display'} .secret-request`);
  await request.getByText(`Agent on ${MACHINE_NAME} wants HARNESS_KEY`).waitFor({ timeout: VIEW_TIMEOUT_MS });
  await request.getByText(`commands on ${MACHINE_NAME}`).waitFor({ timeout: ACT_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--secret-request.png` });
  const isFieldInside = await request.evaluate((element) => {
    const field = element.querySelector('.secret-request-field-input') ?? element;
    return field.getBoundingClientRect().right <= element.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(element).paddingRight);
  });
  assert.ok(isFieldInside, 'the value field stays inside the card');
  await request.locator('.secret-request-field-input').fill('made-up-harness-value');
  await request.getByRole('button', { name: 'Always allow' }).click();
  await request.waitFor({ state: 'detached', timeout: VIEW_TIMEOUT_MS });
  const homeConfigPath = process.env.GLIMMERVOID_CONFIG ?? assert.fail('the harness has a config file');
  await pollFor('home keeps the approval', ACT_TIMEOUT_MS, async () => (fs.readFileSync(homeConfigPath, 'utf8').includes('HARNESS_KEY') ? true : null));
  assert.ok(!fs.readFileSync(machine.configPath, 'utf8').includes('HARNESS_KEY'), 'the machine keeps no approval of its own');
  if (isPhone) await showView(page, 'terminal');
}

async function verifyRename(scene: Scene): Promise<void> {
  const { page, isPhone, machine } = scene;
  await page.locator(isPhone ? '.phone-terminal-name' : '.pane-header .session-name').first().dispatchEvent('dblclick');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(NEW_NAME);
  await page.keyboard.press('Enter');
  await pollFor('the machine stores the new name', ACT_TIMEOUT_MS, async () => (fs.readFileSync(machine.configPath, 'utf8').includes(`"${NEW_NAME}"`) ? true : null));
  await showList(scene);
  await rowOf(scene, NEW_NAME).waitFor({ timeout: ACT_TIMEOUT_MS });
}

async function verifyChangesAndTrace(scene: Scene): Promise<void> {
  const { page, isPhone, shotPrefix } = scene;
  await typeCommand(scene, await openMachineSession(scene), 'edit-shop');
  await page.locator(isPhone ? '[data-action="show-changes"]:visible' : '.session-page-bar [data-action="open-changes"]').first().click();
  await page.locator(`.review-reader .review-reader-file[data-path="${NOTES_FILE_NAME}"]`).click({ timeout: VIEW_TIMEOUT_MS });
  await page.locator('.review-reader [data-line-type="change-addition"]', { hasText: 'typed here' }).first().waitFor({ timeout: VIEW_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--changes.png` });
  await openHomeSession(scene);
  await openMachineSession(scene);
  await page.locator('button[data-action="session-menu"]:visible').first().click();
  await page.locator('.session-menu [data-action="session-trace"]').click();
  await page.locator('.trace-view:visible, .phone-screen[data-screen="trace"]:visible').getByText('left it alone').first().waitFor({ timeout: VIEW_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--trace.png` });
}

async function homeRowFacts({ page, isPhone, sessionId }: MachineSessionOptions): Promise<string[]> {
  return page.locator(`${isPhone ? '.phone-board-list' : '.focus-rail-list'} .session-row[data-id="${sessionId}"]`).evaluateAll((rows) => rows.map((row) => row.getAttribute('aria-label') ?? row.textContent ?? ''));
}

async function verifyHomeRowKept(scene: Scene, factsBefore: string[]): Promise<void> {
  const { page, machine, projectDirectory, sessionId } = scene;
  await showList(scene);
  assert.equal(factsBefore.length, 1, 'the home session has one row');
  assert.deepEqual(await homeRowFacts(scene), factsBefore, 'a machine that lists a session with the id of a home session changes nothing in the home row');
  await rowOf(scene, NAMESAKE_NAME).first().click();
  await page.getByText('Another machine already has a session with this id').first().waitFor({ timeout: ACT_TIMEOUT_MS });
  await openHomeSession(scene);
  await typeCommand(scene, cardOf(scene, sessionId), 'save-note stays home');
  const homeNotesPath = path.join(projectDirectory, NOTES_FILE_NAME);
  await pollFor('the home agent saves its note', ACT_TIMEOUT_MS, async () => (fs.existsSync(homeNotesPath) && fs.readFileSync(homeNotesPath, 'utf8').includes('stays home') ? true : null));
  assert.ok(!(await savedNotes(machine.projectPath)).includes('stays home'), 'typing in the home session never reaches the machine that claims its id');
}

async function verifyConnectionCloses(scene: Scene): Promise<void> {
  assert.ok(scene.machineSockets.length > 0, 'the session was reached over the forwarding path');
  await openHomeSession(scene);
  await pollFor('every connection to the machine closes', ACT_TIMEOUT_MS, async () => (scene.machineSockets.every((socket) => socket.isClosed()) ? true : null));
  const openedBefore = scene.machineSockets.length;
  await scene.page.waitForTimeout(3_000);
  assert.equal(scene.machineSockets.length, openedBefore, 'no connection to the machine opens while no session of it is shown');
}

async function verifyRowRemovalAsks(scene: Scene): Promise<void> {
  const { page, shotPrefix } = scene;
  await showList(scene);
  const item = page.locator('.remote-session:visible', { has: page.locator(`[data-id="remote:${MACHINE_NAME}:${scene.machine.sessionId}"]`) });
  await item.hover();
  await page.screenshot({ path: `${shotPrefix}--machine-row-actions.png` });
  await item.locator('[data-action="remove-session"]').click();
  const keep = page.locator('[data-action="keep-session"]:visible');
  await keep.waitFor({ timeout: VIEW_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--machine-row-confirm.png` });
  await keep.click();
  await item.waitFor({ timeout: ACT_TIMEOUT_MS });
  await verifyConnectionCloses(scene);
}

async function verifyMachineAway(scene: Scene): Promise<void> {
  const { page, isPhone, machine, shotPrefix } = scene;
  await openMachineSession(scene);
  await stopServer(machine.server);
  await cardOf(scene, machine.sessionId).and(page.locator(':not([data-link="live"])')).waitFor({ timeout: VIEW_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--away.png` });
  machine.server = await machine.start();
  await cardOf(scene, machine.sessionId).and(page.locator('[data-link="live"]')).waitFor({ timeout: 2 * VIEW_TIMEOUT_MS });
  await unlinkMachine(machine);
  await cardOf(scene, machine.sessionId).waitFor({ state: 'detached', timeout: ACT_TIMEOUT_MS });
  await page.locator(isPhone ? '.phone-screen[data-screen="board"]' : '.focus-center .session-card').first().waitFor({ timeout: ACT_TIMEOUT_MS });
  assert.equal(await page.locator('.remote-session').count(), 0, 'the rows of a removed machine leave');
}

async function driveMachine(scene: Scene): Promise<void> {
  const { page, shotPrefix } = scene;
  const homeBars = await visibleBarCounts(page);
  await showList(scene);
  const homeFacts = await homeRowFacts(scene);
  await linkMachine(scene.machine);
  await rowOf(scene, SESSION_NAME).waitFor({ timeout: VIEW_TIMEOUT_MS });
  assert.equal(scene.machineSockets.length, 0, 'a linked machine is not connected to until one of its sessions is opened');
  const card = await openMachineSession(scene);
  await verifyTyping(scene, card);
  assert.deepEqual(await visibleBarCounts(page), homeBars, 'a session of a machine draws the same bars as a home session');
  await page.screenshot({ path: `${shotPrefix}--machine-session.png` });
  await verifyDisplayPage(scene, card);
  await verifySecretRequest(scene, card);
  await verifyRename(scene);
  await verifyHomeRowKept(scene, homeFacts);
  await verifyChangesAndTrace(scene);
  await verifyConnectionCloses(scene);
  await verifyRowRemovalAsks(scene);
  await verifyMachineAway(scene);
}

export { ACT_TIMEOUT_MS, cardOf, openHomeSession, openMachineSession, showList, typeCommand, VIEW_TIMEOUT_MS };
export type { MachineSessionOptions, Scene };

export async function verifyMachineSession(options: MachineSessionOptions): Promise<string> {
  const { page, sessionId, isPhone, projectDirectory, shotPrefix } = options;
  const tempDirectory = path.resolve(projectDirectory, '..', '..');
  const machineSockets: WebSocket[] = [];
  page.setDefaultTimeout(ACT_TIMEOUT_MS);
  page.on('websocket', (socket) => { if (KEYED_PATH.test(socket.url())) machineSockets.push(socket); });
  await page.screenshot({ path: `${shotPrefix}--home-session.png` });
  const machine = await startMachine(tempDirectory, path.join(tempDirectory, `session-machine-${isPhone ? 'phone' : 'desktop'}`), { namesakeSessionId: sessionId });
  try {
    await driveMachine({ ...options, machine, machineSockets });
  } finally {
    await unlinkMachine(machine);
    await stopServer(machine.server);
  }
  return 'a session of a second backend opened in the home session view, took typing and paste, showed its Display page, Changes and Trace, had its secret request answered from the vault at home, was renamed on its own machine, left the home session with the same id alone, let its connection close, asked before the Remove control of its row dropped its work, and followed the machine going away, coming back and being removed';
}
