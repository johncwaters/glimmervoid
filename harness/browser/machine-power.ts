import '../support/git-local-env.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator } from 'playwright-core';

import { DIALOG_TIMEOUT_MS, machineWordOf, openPicker, openProjects, remoteRowIds, sentenceStartsOn, shootSettled, shownCard } from './machine-picker.ts';
import type { MachinePickerOptions } from './machine-picker.ts';
import { pollFor } from './review-changes.ts';
import { linkMachine, MACHINE_NAME, startMachine, stopServer, unlinkMachine } from './second-machine.ts';
import type { RunningMachine } from './second-machine.ts';

const SLEEP_WAIT_MS = 120_000;
const WAKE_WAIT_MS = 60_000;
const FAILED_WAKE_TEXT = /It did not wake: its wake command exited with code 3\./;
const FAILED_SLEEP_TEXT = 'It was not put to sleep: its sleep command exited with code 3.';
const POWER_SWITCH = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const pidPath = path.join(__dirname, 'server.pid');
const steps = {
  fail: () => process.exit(3),
  sleep: () => process.kill(Number(fs.readFileSync(pidPath, 'utf8')), 'SIGTERM'),
  wake: () => {
    const { args, env } = JSON.parse(fs.readFileSync(path.join(__dirname, 'launch.json'), 'utf8'));
    const server = spawn(process.execPath, args, { env, detached: true, stdio: 'ignore' });
    fs.writeFileSync(pidPath, String(server.pid));
    server.unref();
  },
};
steps[process.argv[2]]();
`;

interface PowerSwitch {
  commandOf: (step: 'fail' | 'sleep' | 'wake') => string[];
  turnOff: () => void;
}

interface Scene extends MachinePickerOptions {
  machine: RunningMachine;
  powerSwitch: PowerSwitch;
}

function installPowerSwitch(folder: string, { server, launch }: RunningMachine): PowerSwitch {
  const scriptPath = path.join(folder, 'power-switch.cjs');
  const pidPath = path.join(folder, 'server.pid');
  fs.writeFileSync(scriptPath, POWER_SWITCH);
  fs.writeFileSync(path.join(folder, 'launch.json'), JSON.stringify(launch));
  fs.writeFileSync(pidPath, String(server.pid));
  return {
    commandOf: (step) => ['node', scriptPath, step],
    turnOff: () => {
      try {
        process.kill(Number(fs.readFileSync(pidPath, 'utf8')), 'SIGTERM');
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    },
  };
}

function setPower(power: Record<string, unknown>): void {
  const configPath = process.env.GLIMMERVOID_CONFIG ?? assert.fail('the harness has a config file');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  Object.assign(config.machines.find(({ name }: { name: string }) => name === MACHINE_NAME), power);
  fs.writeFileSync(configPath, JSON.stringify(config));
}

function lineOf({ page }: MachinePickerOptions): Locator {
  return page.locator('.machine-line:visible');
}

async function lineReads(scene: Scene, text: string | RegExp, timeoutMs = DIALOG_TIMEOUT_MS): Promise<void> {
  await lineOf(scene).filter({ hasText: text }).waitFor({ timeout: timeoutMs });
}

async function machineIsOn(scene: Scene): Promise<void> {
  await scene.page.locator('.machine-line[data-link="connected"]:visible').waitFor({ timeout: WAKE_WAIT_MS });
  assert.equal(await lineOf(scene).getByRole('button', { name: 'Wake' }).count(), 0, 'a machine that is on has no Wake control');
}

async function turnOff(scene: Scene): Promise<void> {
  scene.powerSwitch.turnOff();
  await lineOf(scene).getByRole('button', { name: `Wake ${MACHINE_NAME}` }).waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function chooseStoppedMachine(scene: Scene): Promise<Locator> {
  const dialog = await openPicker(scene);
  await machineWordOf(dialog).click();
  await dialog.getByRole('option', { name: MACHINE_NAME }).click();
  await sentenceStartsOn(dialog, MACHINE_NAME);
  assert.ok(await dialog.getByRole('button', { name: 'Start session' }).isDisabled(), 'nothing starts on a machine that is off');
  return dialog;
}

async function pressWake(within: Locator): Promise<void> {
  const wake = within.getByRole('button', { name: `Wake ${MACHINE_NAME}` });
  await wake.click();
  await within.getByText('Turning it on.').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  assert.ok(await wake.isDisabled(), 'one press at a time');
  assert.equal((await wake.textContent())?.trim(), 'Wake', 'the label never changes');
}

async function verifyFailedSleep(scene: Scene): Promise<void> {
  await lineReads(scene, FAILED_SLEEP_TEXT, SLEEP_WAIT_MS);
  await machineIsOn(scene);
  await shootSettled(scene, 'power-sleep-failed');
  const dialog = await openPicker(scene);
  await machineWordOf(dialog).click();
  const option = dialog.getByRole('option', { name: MACHINE_NAME });
  await option.getByText('did not sleep').waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await shootSettled(scene, 'power-picker-sleep-failed');
  await option.click();
  await (await openProjects(dialog)).getByRole('option', { name: 'shop' }).first().waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
}

async function verifySleepingMachine(scene: Scene): Promise<void> {
  await lineReads(scene, 'Asleep', SLEEP_WAIT_MS);
  assert.ok((await remoteRowIds(scene.page)).length > 0, 'its rows stay');
  await shootSettled(scene, 'power-asleep');
  const dialog = await chooseStoppedMachine(scene);
  await dialog.getByText(`${MACHINE_NAME} is asleep`).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await shootSettled(scene, 'power-picker-asleep');
  await dialog.getByRole('button', { name: `Wake ${MACHINE_NAME}` }).click();
  await dialog.getByText(FAILED_WAKE_TEXT).waitFor({ timeout: DIALOG_TIMEOUT_MS });
  await shootSettled(scene, 'power-picker-failed');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached', timeout: DIALOG_TIMEOUT_MS });
  await lineReads(scene, FAILED_WAKE_TEXT);
  await shootSettled(scene, 'power-failed');
}

async function verifyWakeOnLine(scene: Scene): Promise<void> {
  setPower({ wakeCommand: scene.powerSwitch.commandOf('wake'), sleepCommand: null, idleSleepMinutes: null });
  await scene.page.waitForTimeout(1_000);
  await pressWake(lineOf(scene));
  await shootSettled(scene, 'power-waking');
  await machineIsOn(scene);
}

async function verifyStartOnStoppedMachine(scene: Scene): Promise<void> {
  await turnOff(scene);
  const idsBefore = await remoteRowIds(scene.page);
  const dialog = await chooseStoppedMachine(scene);
  await pressWake(dialog);
  await shootSettled(scene, 'power-picker-waking');
  await dialog.locator('#add-session-pick').getByRole('option').first().waitFor({ timeout: WAKE_WAIT_MS });
  await (await openProjects(dialog)).getByRole('option', { name: 'shop' }).first().click();
  await dialog.getByRole('button', { name: 'Start session' }).click();
  const rowId = await pollFor('the new session is listed', DIALOG_TIMEOUT_MS, async () => (await remoteRowIds(scene.page)).find((id) => !idsBefore.includes(id)) ?? null);
  await shownCard(scene, rowId.slice(rowId.lastIndexOf(':') + 1)).waitFor({ timeout: DIALOG_TIMEOUT_MS });
}

async function verifyRowOfStoppedMachine(scene: Scene): Promise<void> {
  const { page, isPhone, sessionId, machine } = scene;
  if (isPhone) await page.locator('#phone-key-board').click();
  if (!isPhone) await page.locator(`.focus-rail-list .session-row[data-id="${sessionId}"]`).first().click();
  await turnOff(scene);
  await page.locator(`.remote-session [data-id="remote:${MACHINE_NAME}:${machine.sessionId}"]:visible`).click();
  await shownCard(scene, machine.sessionId).and(page.locator('[data-link="live"]')).waitFor({ timeout: WAKE_WAIT_MS });
}

export async function verifyMachinePower(options: MachinePickerOptions): Promise<string> {
  const { page, isPhone, projectDirectory } = options;
  const tempDirectory = path.resolve(projectDirectory, '..', '..');
  const folder = path.join(tempDirectory, `power-${isPhone ? 'phone' : 'desktop'}`);
  if (isPhone) await page.locator('#phone-key-board').click();
  const machine = await startMachine(tempDirectory, folder);
  const powerSwitch = installPowerSwitch(folder, machine);
  const scene: Scene = { ...options, machine, powerSwitch };
  try {
    await linkMachine(machine);
    setPower({ wakeCommand: powerSwitch.commandOf('fail'), wakeDeadlineSeconds: 60, sleepCommand: powerSwitch.commandOf('fail'), idleSleepMinutes: 1 });
    await verifyFailedSleep(scene);
    setPower({ sleepCommand: powerSwitch.commandOf('sleep') });
    await verifySleepingMachine(scene);
    await verifyWakeOnLine(scene);
    await verifyStartOnStoppedMachine(scene);
    await verifyRowOfStoppedMachine(scene);
  } finally {
    await unlinkMachine(machine);
    powerSwitch.turnOff();
    await stopServer(machine.server);
  }
  return 'a failed sleep said why on the line of a machine that stayed on, an idle machine slept, a failed wake said why on its line and in the picker, and the Wake control, a start from the picker and a press on a session row each turned it on again';
}
