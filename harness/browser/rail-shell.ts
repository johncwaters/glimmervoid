import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Locator, Page, WebSocket } from 'playwright-core';

import { createProject } from '../site-capture/isolated-glimmervoid.ts';
import { remoteRowIds, shootSettled, shownCard } from './machine-picker.ts';
import type { MachinePickerOptions } from './machine-picker.ts';
import { pollFor } from './review-changes.ts';
import { linkMachine, MACHINE_NAME, SESSION_NAME, startMachine, stopServer, unlinkMachine } from './second-machine.ts';
import type { RunningMachine } from './second-machine.ts';

const STEP_TIMEOUT_MS = 20_000;
const WAKE_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 10_000;
const KEYED_PATH = /\/frames\/[0-9a-f]{64}\//;
const SHARED_GITHUB_ORIGIN = 'https://github.com/acme/shared-shop.git';
const STRIP_MAX_WIDTH_PX = 60;
const BUTTON_WIDTH_TOLERANCE_PX = 2;

const WAKE_RUNNER = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { args, env } = JSON.parse(fs.readFileSync(path.join(__dirname, 'launch.json'), 'utf8'));
const server = spawn(process.execPath, args, { env, detached: true, stdio: 'ignore' });
const tempPath = path.join(__dirname, 'woken.pid.tmp');
const pidPath = path.join(__dirname, 'woken.pid');
fs.writeFileSync(tempPath, String(server.pid));
fs.renameSync(tempPath, pidPath);
server.unref();
`;

interface SavedProject {
  id: string;
  name: string;
  path: string;
  agent?: string;
}

interface RailShellScene extends MachinePickerOptions {
  sharedHomeRepo: string;
  machine: RunningMachine;
  machineSockets: WebSocket[];
  wakeScriptPath: string;
  wokenPidPath: string;
}

function readSavedProjects(configPath: string): SavedProject[] {
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { projects?: SavedProject[] };
  return parsed.projects ?? [];
}

function homeConfigPath(): string {
  const configPath = process.env.GLIMMERVOID_CONFIG;
  assert.ok(configPath, 'the harness exposes GLIMMERVOID_CONFIG');
  return configPath;
}

function setGitOrigin(folder: string, originUrl: string): void {
  execFileSync('git', ['remote', 'set-url', 'origin', originUrl], { cwd: folder });
}

function addHomeProject(project: SavedProject): void {
  const configPath = homeConfigPath();
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { projects?: SavedProject[] };
  config.projects = [...(config.projects ?? []), project];
  fs.writeFileSync(configPath, JSON.stringify(config));
}

function shellButton(page: Page): Locator {
  return page.locator('#rail-tools [data-action="open-new-terminal"]:visible');
}

function shellMenu(page: Page): Locator {
  return page.locator('.rail-shell-menu:visible');
}

async function activeDataAction(page: Page): Promise<string> {
  return page.evaluate(() => document.activeElement?.getAttribute('data-action') ?? '');
}

async function focusHomeSession(page: Page, sessionId: string): Promise<void> {
  const row = page.locator(`#focus-rail .session-row[data-id="${sessionId}"]`).first();
  await row.waitFor({ timeout: STEP_TIMEOUT_MS });
  await row.click();
  await page.locator(`.focus-center .session-card[data-id="${sessionId}"]:visible`).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function waitForAddedHomeProject(idsBefore: readonly string[]): Promise<SavedProject> {
  const configPath = homeConfigPath();
  return pollFor('the new home shell session is saved', STEP_TIMEOUT_MS, async () => (
    readSavedProjects(configPath).find((project) => !idsBefore.includes(project.id)) ?? null
  ));
}

async function waitForAddedRemoteProject(page: Page, machine: RunningMachine, remoteIdsBefore: readonly string[]): Promise<SavedProject> {
  const rowId = await pollFor('the new remote shell row appears', WAKE_TIMEOUT_MS, async () => (
    (await remoteRowIds(page)).find((id) => !remoteIdsBefore.includes(id)) ?? null
  ));
  assert.match(rowId, new RegExp(`^remote:${MACHINE_NAME}:`), 'the new shell runs on the linked machine');
  const sessionId = rowId.slice(rowId.lastIndexOf(':') + 1);
  await shownCard({ page, isPhone: false, sessionId, projectDirectory: '', shotPrefix: '' }, sessionId)
    .and(page.locator('[data-link="live"]'))
    .waitFor({ timeout: WAKE_TIMEOUT_MS });
  return pollFor('the remote shell is recorded on the linked machine', STEP_TIMEOUT_MS, async () => (
    readSavedProjects(machine.configPath).find((project) => project.id === sessionId) ?? null
  ));
}

async function verifySingleMachineFlows(options: MachinePickerOptions): Promise<void> {
  const { page, sessionId, projectDirectory } = options;
  const folderName = path.basename(projectDirectory);
  const trigger = shellButton(page);
  await trigger.waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(await trigger.getAttribute('aria-haspopup'), null, 'with no linked machine the shell button opens directly without a menu');
  assert.equal(await trigger.getAttribute('aria-label'), `New terminal in ${folderName}`, 'the single-machine label names the focused folder');

  const idsBeforeFocused = readSavedProjects(homeConfigPath()).map((project) => project.id);
  await trigger.click();
  const repoShell = await waitForAddedHomeProject(idsBeforeFocused);
  assert.equal(repoShell.agent, 'shell', 'the rail shell button creates a shell session');
  assert.equal(repoShell.path, projectDirectory, 'a focused session opens the rail shell in that repository folder');
  await page.locator(`.focus-center .session-card[data-id="${repoShell.id}"]:visible`).waitFor({ timeout: STEP_TIMEOUT_MS });

  await page.locator('#rail-tools [data-action="open-shortcuts-help"]:visible').click();
  await pollFor('the shell button drops the folder suffix when another primary view is open', STEP_TIMEOUT_MS, async () => (
    (await trigger.getAttribute('aria-label')) === 'New terminal' ? true : null
  ));
  const idsBeforeUnfocused = readSavedProjects(homeConfigPath()).map((project) => project.id);
  await trigger.click();
  const homeShell = await waitForAddedHomeProject(idsBeforeUnfocused);
  assert.equal(homeShell.agent, 'shell', 'an unfocused press still opens a shell session');
  assert.equal(homeShell.path, os.homedir(), 'with no session focused the rail shell opens in the home folder');
  await page.locator(`.focus-center .session-card[data-id="${homeShell.id}"]:visible`).waitFor({ timeout: STEP_TIMEOUT_MS });

  await focusHomeSession(page, sessionId);
}

async function verifyMenuKeyboardSequence(page: Page, menu: Locator, machineSockets: readonly WebSocket[]): Promise<void> {
  const laptopAction = `open-new-terminal-machine:${MACHINE_NAME}`;
  await page.keyboard.press('ArrowDown');
  assert.equal(await activeDataAction(page), laptopAction, 'ArrowDown moves focus to the linked machine row');
  await page.keyboard.press('ArrowUp');
  assert.equal(await activeDataAction(page), 'open-new-terminal-home', 'ArrowUp moves focus back to This machine');
  await page.keyboard.press('l');
  assert.equal(await activeDataAction(page), laptopAction, 'typeahead jumps focus to the matching linked machine row');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  assert.equal(await activeDataAction(page), 'open-new-terminal', 'Escape closes the device menu and returns focus to the shell trigger');

  for (const key of ['Enter', 'Space'] as const) {
    await page.keyboard.press(key);
    await menu.waitFor({ timeout: STEP_TIMEOUT_MS });
    assert.equal(machineSockets.length, 0, `${key}-opening the shell menu opens zero machine sockets`);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  }
}

async function verifyMenuAndKeyboard(scene: RailShellScene): Promise<void> {
  const { page, sharedHomeRepo, machineSockets } = scene;
  const folderName = path.basename(sharedHomeRepo);
  const trigger = shellButton(page);
  const boardButton = page.locator('#rail-tools [data-action="toggle-board"]:visible');
  await pollFor('the shell button switches to a device menu trigger', STEP_TIMEOUT_MS, async () => (
    (await trigger.getAttribute('aria-haspopup')) === 'menu' ? true : null
  ));
  assert.equal(machineSockets.length, 0, 'linking a machine opens zero machine sockets before selection');

  const triggerBox = await trigger.boundingBox();
  const boardBox = await boardButton.boundingBox();
  assert.ok(triggerBox && boardBox, 'rail footer buttons have bounding boxes');
  assert.ok(
    Math.abs(triggerBox.width - boardBox.width) <= BUTTON_WIDTH_TOLERANCE_PX,
    `the device-menu shell trigger keeps its single-button width (${triggerBox.width}px vs ${boardBox.width}px)`,
  );

  await trigger.click();
  const menu = shellMenu(page);
  await menu.waitFor({ timeout: STEP_TIMEOUT_MS });
  const homeItem = menu.locator('[data-action="open-new-terminal-home"]');
  const laptopItem = menu.locator(`[data-action="open-new-terminal-machine:${MACHINE_NAME}"]`);
  await homeItem.locator('.popup-menu-item-detail', { hasText: folderName }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await laptopItem.locator('.popup-menu-item-detail', { hasText: 'shop' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(machineSockets.length, 0, 'opening the shell device menu opens zero machine sockets');
  await shootSettled(scene, 'rail-shell-menu-open');
  assert.equal(machineSockets.length, 0, 'waiting on the open shell menu opens zero machine sockets');
  await verifyMenuKeyboardSequence(page, menu, machineSockets);
}

async function verifyCollapsedRailMenu(scene: RailShellScene): Promise<void> {
  const { page, machineSockets } = scene;
  await page.locator('.rail-toggle').click();
  await page.locator('#app-body[data-rail-collapsed]').waitFor({ timeout: STEP_TIMEOUT_MS });
  const railRect = await page.locator('.rail').boundingBox();
  assert.ok(railRect && railRect.width <= STRIP_MAX_WIDTH_PX, 'collapsed rail stays inside the 52px strip');

  const trigger = shellButton(page);
  const triggerBox = await trigger.boundingBox();
  assert.ok(triggerBox && triggerBox.x + triggerBox.width <= railRect.x + railRect.width + 1, 'the shell trigger stays inside the collapsed rail column');
  await trigger.click();
  const menu = shellMenu(page);
  await menu.waitFor({ timeout: STEP_TIMEOUT_MS });
  const menuBox = await menu.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(menuBox && viewport, 'collapsed rail menu and viewport have bounds');
  assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= viewport.width, 'collapsed rail menu stays horizontally inside the viewport');
  assert.ok(menuBox.y >= 0 && menuBox.y + menuBox.height <= viewport.height, 'collapsed rail menu stays vertically inside the viewport');
  assert.equal(machineSockets.length, 0, 'opening the collapsed rail shell menu opens zero machine sockets');
  await shootSettled(scene, 'rail-shell-collapsed-menu');

  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await page.locator('.rail-toggle').click();
  await pollFor('the rail expands again', STEP_TIMEOUT_MS, async () => (
    (await page.locator('#app-body[data-rail-collapsed]').count()) === 0 ? true : null
  ));
}

async function verifyCrossDeviceLaunches(scene: RailShellScene): Promise<void> {
  const { page, machine, sharedHomeRepo } = scene;
  const remoteIdsBefore = await remoteRowIds(page);
  await shellButton(page).click();
  const menu = shellMenu(page);
  await menu.waitFor({ timeout: STEP_TIMEOUT_MS });
  await menu.locator(`[data-action="open-new-terminal-machine:${MACHINE_NAME}"]`).click();
  const remoteShell = await waitForAddedRemoteProject(page, machine, remoteIdsBefore);
  assert.equal(remoteShell.agent, 'shell', 'choosing a linked machine opens a shell there');
  assert.equal(remoteShell.path, machine.projectPath, 'the linked machine opens its own matching repository checkout, never the host path');

  const homeIdsBefore = readSavedProjects(homeConfigPath()).map((project) => project.id);
  await shellButton(page).click();
  await menu.waitFor({ timeout: STEP_TIMEOUT_MS });
  const homeItem = menu.locator('[data-action="open-new-terminal-home"]');
  await homeItem.locator('.popup-menu-item-detail', { hasText: path.basename(sharedHomeRepo) }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await homeItem.click();
  const matchingHomeShell = await waitForAddedHomeProject(homeIdsBefore);
  assert.equal(matchingHomeShell.agent, 'shell', 'choosing This machine while focused on a remote repo opens a local shell');
  assert.equal(matchingHomeShell.path, sharedHomeRepo, 'choosing This machine resolves its own matching checkout, never the remote path');
  await page.locator(`.focus-center .session-card[data-id="${matchingHomeShell.id}"]:visible`).waitFor({ timeout: STEP_TIMEOUT_MS });
}

function configureMachineWake(wakeCommand: string[]): void {
  const configPath = homeConfigPath();
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { machines?: Record<string, unknown>[] };
  const entry = config.machines?.find((machine) => machine.name === MACHINE_NAME);
  assert.ok(entry, 'the linked machine entry exists in home config');
  Object.assign(entry, { wakeCommand, wakeDeadlineSeconds: 60 });
  fs.writeFileSync(configPath, JSON.stringify(config));
}

async function verifyAwayAndWakeFlows(scene: RailShellScene): Promise<void> {
  const { page, machine, wakeScriptPath } = scene;
  await stopServer(machine.server);
  await page.locator('.machine-line', { hasText: /reconnecting|unreachable/i }).waitFor({ timeout: STEP_TIMEOUT_MS });

  await shellButton(page).click();
  const menu = shellMenu(page);
  await menu.waitFor({ timeout: STEP_TIMEOUT_MS });
  const disabledLaptop = menu.locator(`[data-action="open-new-terminal-machine:${MACHINE_NAME}"]`);
  assert.ok(await disabledLaptop.isDisabled(), 'a non-wakeable away linked machine is disabled in the shell menu');
  assert.match((await disabledLaptop.locator('.popup-menu-item-detail').textContent()) ?? '', /reconnecting|unreachable/i);
  await shootSettled(scene, 'rail-shell-menu-away');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });

  configureMachineWake(['node', wakeScriptPath]);
  await page.locator('.machine-line').getByRole('button', { name: `Wake ${MACHINE_NAME}` }).waitFor({ timeout: STEP_TIMEOUT_MS });

  const remoteIdsBeforeWake = await remoteRowIds(page);
  await shellButton(page).click();
  await menu.waitFor({ timeout: STEP_TIMEOUT_MS });
  const wakeableLaptop = menu.locator(`[data-action="open-new-terminal-machine:${MACHINE_NAME}"]`);
  assert.equal(await wakeableLaptop.isDisabled(), false, 'a wakeable away linked machine stays enabled in the shell menu');
  await wakeableLaptop.click();
  const wokenShell = await waitForAddedRemoteProject(page, machine, remoteIdsBeforeWake);
  assert.equal(wokenShell.agent, 'shell', 'choosing a wakeable machine opens a shell once awake');
  assert.equal(wokenShell.path, machine.projectPath, 'the shell opened after waking lands in that machine\'s matching repository');
}

function signalProcess(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

async function stopWokenPid(wokenPidPath: string): Promise<void> {
  if (!fs.existsSync(wokenPidPath)) return;
  const raw = fs.readFileSync(wokenPidPath, 'utf8').trim();
  if (!/^\d+$/.test(raw)) return;
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (!signalProcess(pid, 'SIGTERM')) return;
  try {
    await pollFor('the woken second machine exits after SIGTERM', STOP_TIMEOUT_MS, async () => (
      signalProcess(pid, 0) ? null : true
    ));
  } catch {
    if (!signalProcess(pid, 'SIGKILL')) return;
    await pollFor('the woken second machine exits after SIGKILL', STOP_TIMEOUT_MS, async () => (
      signalProcess(pid, 0) ? null : true
    ));
  }
}

async function cleanupMachineScene(machine: RunningMachine, wokenPidPath: string): Promise<void> {
  const outcomes = await Promise.allSettled([
    unlinkMachine(machine),
    stopServer(machine.server),
    stopWokenPid(wokenPidPath),
  ]);
  const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
  if (failed) throw failed.reason;
}

export async function verifyRailShell(options: MachinePickerOptions): Promise<string> {
  const { page, projectDirectory } = options;
  await verifySingleMachineFlows(options);

  const tempDirectory = path.resolve(projectDirectory, '..', '..');
  const machineFolder = path.join(tempDirectory, 'rail-shell-machine');
  const sharedHomeParent = path.join(tempDirectory, 'rail-shell-home');
  const sharedHomeRepo = await createProject(sharedHomeParent, 'home-shop');
  setGitOrigin(sharedHomeRepo, SHARED_GITHUB_ORIGIN);
  const sharedHomeSessionId = crypto.randomUUID();
  addHomeProject({ id: sharedHomeSessionId, name: 'home shared shop', path: sharedHomeRepo, agent: 'shell' });
  await focusHomeSession(page, sharedHomeSessionId);

  const machineSockets: WebSocket[] = [];
  page.on('websocket', (socket) => {
    if (KEYED_PATH.test(socket.url())) machineSockets.push(socket);
  });

  const machine = await startMachine(tempDirectory, machineFolder);
  const wakeScriptPath = path.join(machineFolder, 'wake-laptop.cjs');
  const wokenPidPath = path.join(machineFolder, 'woken.pid');
  fs.writeFileSync(wakeScriptPath, WAKE_RUNNER);
  fs.writeFileSync(path.join(machineFolder, 'launch.json'), JSON.stringify(machine.launch));

  const scene: RailShellScene = { ...options, sharedHomeRepo, machine, machineSockets, wakeScriptPath, wokenPidPath };
  try {
    setGitOrigin(machine.projectPath, SHARED_GITHUB_ORIGIN);
    await linkMachine(machine);
    await page.locator('.machine-line[data-link="connected"]:visible').waitFor({ timeout: STEP_TIMEOUT_MS });
    await page.locator('.remote-session button', { hasText: SESSION_NAME }).waitFor({ timeout: STEP_TIMEOUT_MS });
    await verifyMenuAndKeyboard(scene);
    await verifyCollapsedRailMenu(scene);
    await verifyCrossDeviceLaunches(scene);
    await verifyAwayAndWakeFlows(scene);
  } finally {
    await cleanupMachineScene(machine, wokenPidPath);
  }
  return 'the rail shell button opened focused-repo and home shells on one machine, switched to a zero-socket keyboard-navigable device menu in open and collapsed rails when linked, matched repositories across machines without leaking paths, disabled non-wakeable away machines, and woke a wakeable machine to launch a shell';
}
