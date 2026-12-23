import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FrameLocator, Page } from 'playwright-core';

import { createPairingsStore } from '../../server/pairings-store.ts';
import { reserveFreePort } from '../../tests/helpers/http-server.ts';
import { createProject } from '../site-capture/isolated-glimmervoid.ts';
import { verifyAddSessionOnMachine, verifyPickerWithNoMachine } from './machine-add-session.ts';
import { pollFor } from './review-changes.ts';
import { showView } from './show-view.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MACHINE_NAME = 'laptop';
const SESSION_NAME = 'laptop shop';
const NOTES_FILE_NAME = 'saved-notes.md';
const BUILD_TIMEOUT_MS = 240_000;
const BOOT_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 60_000;
const VIEW_TIMEOUT_MS = 20_000;
const ACT_TIMEOUT_MS = 10_000;
const FRAME = 'iframe.remote-view-frame';
const FRAME_TERMINAL_INPUT = '.xterm-helper-textarea';
const HOME_PHONE_NAVIGATION = '#phone-shell .phone-keys .cassette-deck';
const KEYED_PATH = /\/frames\/[0-9a-f]{64}\//;
const runFile = promisify(execFile);

interface MachineFrameOptions {
  page: Page;
  isPhone: boolean;
  projectDirectory: string;
  shotPrefix: string;
}

interface RunningMachine {
  server: ChildProcess;
  projectPath: string;
  pairingLink: string;
  start: () => Promise<ChildProcess>;
}

let builtClient: Promise<string> | null = null;

function builtClientDirectory(tempDirectory: string): Promise<string> {
  builtClient ??= (async () => {
    const clientDirectory = path.join(tempDirectory, 'machine-client');
    await runFile(process.execPath, [path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', clientDirectory, '--emptyOutDir', '--logLevel', 'warn', '--bypass-lock'], { cwd: REPO_ROOT, timeout: BUILD_TIMEOUT_MS });
    return clientDirectory;
  })();
  return builtClient;
}

async function startServer(clientDirectory: string, port: number, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const server = spawn(process.execPath, [path.join(import.meta.dirname, 'machine-server.ts'), clientDirectory, String(port)], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [server.stdout, server.stderr]) stream?.on('data', (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-4000); });
  await pollFor('the second machine is listening', BOOT_TIMEOUT_MS, async () => {
    assert.equal(server.exitCode, null, `the second machine stopped while starting: ${output}`);
    return output.includes('machine server ready') ? true : null;
  });
  return server;
}

async function stopServer(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => { server.once('exit', () => { resolve(); }); });
  server.kill('SIGTERM');
  const forcedStop = setTimeout(() => { server.kill('SIGKILL'); }, ACT_TIMEOUT_MS);
  await exited;
  clearTimeout(forcedStop);
}

async function startMachine(tempDirectory: string, folder: string): Promise<RunningMachine> {
  const projectPath = await createProject(folder, 'shop', path.join(REPO_ROOT, 'harness', 'site-capture', 'fixtures', 'demo', 'shop'));
  const [localPort, remotePort] = [await reserveFreePort(), await reserveFreePort()];
  const glimmervoidHome = path.join(folder, 'home');
  const configPath = path.join(glimmervoidHome, 'config.json');
  const userHome = path.join(folder, 'user-home');
  for (const directory of [glimmervoidHome, userHome]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    port: localPort,
    remote: { port: remotePort },
    projects: [{ id: crypto.randomUUID(), name: SESSION_NAME, path: projectPath, agent: 'claude-code' }],
    repoRoots: [path.dirname(projectPath)],
    debugMode: true,
    autoResume: false,
    sessionMemoryReserveMB: 0,
    branchGc: { enabled: false },
    usage: { enabled: false },
    capture: { enabled: false },
    postTurnChecks: { enabled: false },
    checkForUpdates: false,
    telemetry: { enabled: false },
  }));
  const env = { ...process.env, HOME: userHome, GLIMMERVOID_HOME: glimmervoidHome, GLIMMERVOID_CONFIG: configPath, GLIMMERVOID_PORT: String(localPort), CLAUDE_CONFIG_DIR: path.join(folder, 'claude') };
  const start = async () => startServer(await builtClientDirectory(tempDirectory), localPort, env);
  const server = await start();
  const minted = createPairingsStore({ filePath: path.join(glimmervoidHome, 'pairings.json') }).mintPending({ name: 'home dashboard' });
  assert.ok(minted, 'the second machine mints a pairing link');
  return { server, projectPath, pairingLink: `http://127.0.0.1:${remotePort}/pair/${minted.token}`, start };
}

async function runMachineCommand(...commandWords: string[]): Promise<void> {
  await runFile(process.execPath, [path.join(REPO_ROOT, 'bin', 'glimmervoid.ts'), 'machine', ...commandWords], { cwd: REPO_ROOT, env: process.env, timeout: COMMAND_TIMEOUT_MS });
}

async function savedNotes(projectPath: string): Promise<string> {
  const worktrees = await runFile('git', ['worktree', 'list', '--porcelain'], { cwd: projectPath });
  const folders = worktrees.stdout.split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
  return folders.map((folder) => path.join(folder, NOTES_FILE_NAME)).filter((filePath) => fs.existsSync(filePath)).map((filePath) => fs.readFileSync(filePath, 'utf8')).join('');
}

async function noteIsSaved(projectPath: string, note: string): Promise<void> {
  await pollFor(`the agent on ${MACHINE_NAME} saves "${note}"`, ACT_TIMEOUT_MS, async () => ((await savedNotes(projectPath)).includes(note) ? true : null));
}

async function openRemoteSession(page: Page, isPhone: boolean): Promise<FrameLocator> {
  await page.locator(isPhone ? '.phone-board-list .remote-session button' : '.focus-rail-list .remote-session button').first().click();
  await page.locator(`${FRAME}[data-shown]`).waitFor({ timeout: VIEW_TIMEOUT_MS });
  const frame = page.frameLocator(`${FRAME}[data-shown]`);
  await frame.locator('body[data-embed-view="session"]').waitFor({ timeout: VIEW_TIMEOUT_MS });
  await frame.locator('.session-card[data-link="live"]').first().waitFor({ timeout: VIEW_TIMEOUT_MS });
  return frame;
}

async function verifyFrameIsClosedIn(page: Page): Promise<void> {
  const facts = await page.locator(FRAME).evaluateAll((frames) => frames.map((frame) => ({ sandbox: frame.getAttribute('sandbox') ?? '', allow: frame.getAttribute('allow') ?? '' })));
  assert.equal(facts.length, 1, 'one frame per machine');
  assert.ok(!facts[0].sandbox.includes('allow-same-origin'), 'the frame has an opaque origin');
  assert.ok(!facts[0].allow.includes('clipboard-read'), 'the frame may not read the clipboard');
  assert.ok(!KEYED_PATH.test(page.url()), 'the page address holds no frame path');
}

async function verifyTyping(page: Page, frame: FrameLocator, isPhone: boolean, projectPath: string): Promise<void> {
  await frame.locator('.session-card[data-state="IDLE"]').first().waitFor({ timeout: VIEW_TIMEOUT_MS });
  if (isPhone) await frame.locator('.xterm-screen').first().click();
  await frame.locator(`${FRAME_TERMINAL_INPUT}:focus`).first().waitFor({ state: 'attached', timeout: ACT_TIMEOUT_MS });
  await page.keyboard.type('save-note typed here');
  await page.keyboard.press('Enter');
  await noteIsSaved(projectPath, 'typed here');
}

async function verifyPaste(page: Page, projectPath: string): Promise<void> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
  await page.evaluate(() => navigator.clipboard.writeText('save-note pasted here'));
  await page.keyboard.press('ControlOrMeta+v');
  await page.keyboard.press('Enter');
  await noteIsSaved(projectPath, 'pasted here');
}

async function clipboardHolds(page: Page, expected: RegExp): Promise<void> {
  await pollFor(`the clipboard holds ${String(expected)}`, ACT_TIMEOUT_MS, async () => (expected.test(await page.evaluate(() => navigator.clipboard.readText())) ? true : null));
}

async function verifyTerminalCopy(page: Page, frame: FrameLocator, isPhone: boolean): Promise<void> {
  if (isPhone) {
    await frame.locator('.phone-key-more').click();
    assert.equal(await frame.locator('[data-key="paste"]').count(), 0, 'a framed key strip offers no Paste, because the frame may not read the clipboard');
    assert.ok(await page.locator(HOME_PHONE_NAVIGATION).isVisible(), 'a session of another machine keeps the home navigation bar');
    await frame.locator('.phone-key-more-sheet [data-key="copy-screen"]').click();
    await clipboardHolds(page, /tick/);
    return;
  }
  const box = await frame.locator('.xterm-screen').first().boundingBox();
  assert.ok(box, 'the terminal has a box');
  await page.mouse.move(box.x + 4, box.y + 8);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + 60, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press('ControlOrMeta+c');
  await clipboardHolds(page, /^(?!save-note)[\s\S]{10,}/);
}

async function verifyChanges(page: Page, frame: FrameLocator, isPhone: boolean, shotPrefix: string): Promise<void> {
  await frame.locator(isPhone ? '[data-action="show-changes"]' : '.session-page-bar [data-action="open-changes"]').first().click();
  await frame.locator(`.review-reader .review-reader-file[data-path="${NOTES_FILE_NAME}"]`).click({ timeout: VIEW_TIMEOUT_MS });
  await frame.locator('.review-reader [data-line-type="change-addition"]', { hasText: 'typed here' }).first().waitFor({ timeout: VIEW_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--changes.png` });
}

async function verifyTrace(page: Page, frame: FrameLocator, shotPrefix: string): Promise<void> {
  await frame.locator('button[data-action="session-menu"]:visible').first().click();
  await frame.locator('.session-menu [data-action="session-trace"]').click();
  await frame.locator('.trace-view:visible, .phone-screen[data-screen="trace"]:visible').getByText('left it alone').first().waitFor({ timeout: VIEW_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--trace.png` });
}

async function verifyNestedFrameKeepsNoPath(frame: FrameLocator): Promise<void> {
  const seen = await frame.locator('body').evaluate(async (body) => {
    const nested = document.createElement('iframe');
    nested.setAttribute('sandbox', 'allow-scripts');
    nested.src = `data:text/html;charset=utf-8,${encodeURIComponent('<!doctype html><script>parent.postMessage({probe: true, base: document.baseURI, referrer: document.referrer}, "*")</script>')}`;
    const answer = new Promise<string>((resolve) => {
      window.addEventListener('message', (event) => { if (event.data?.probe) resolve(JSON.stringify(event.data)); });
    });
    body.append(nested);
    const text = await answer;
    nested.remove();
    return text;
  });
  assert.ok(!KEYED_PATH.test(seen), 'a data frame inside the framed dashboard learns no frame path');
}

async function returnToMachineList(page: Page, isPhone: boolean): Promise<void> {
  if (isPhone) await page.locator('#phone-key-board').click();
}

async function verifyDrawnOnce(page: Page, frame: FrameLocator, isPhone: boolean): Promise<void> {
  assert.equal(await frame.locator(':is(.focus-rail-host, .focus-rail-resizer, .phone-keys):visible').count(), 0, 'a framed session draws no session list and no navigation bar of its own');
  if (!isPhone) return;
  await page.locator('.phone-screen[data-screen="terminal"] .phone-terminal-bar').waitFor({ state: 'hidden', timeout: ACT_TIMEOUT_MS });
  assert.equal(await frame.locator('.phone-terminal-bar:visible').count(), 1, 'one top bar, the one of the session');
  assert.ok(await page.locator(HOME_PHONE_NAVIGATION).isVisible(), 'the home navigation bar stays');
}

async function verifyPhoneDisplay(page: Page, frame: FrameLocator, shotPrefix: string): Promise<void> {
  await showView(page, 'display');
  await frame.locator('.phone-screen[data-screen="display"] .phone-display-session', { hasText: SESSION_NAME }).waitFor({ timeout: VIEW_TIMEOUT_MS });
  assert.equal(await page.getByText('No session selected').locator('visible=true').count(), 0, 'the home Display screen stays behind the one of the session');
  assert.equal(await page.locator(FRAME).count(), 1, 'the same frame shows the Display');
  await page.screenshot({ path: `${shotPrefix}--display.png` });
  await showView(page, 'terminal');
  await frame.locator('.phone-screen[data-screen="terminal"] .session-card[data-link="live"]').first().waitFor({ timeout: VIEW_TIMEOUT_MS });
}

async function verifyUnreachable(page: Page, isPhone: boolean, machine: RunningMachine, shotPrefix: string): Promise<void> {
  await stopServer(machine.server);
  await page.locator('.remote-view-notice', { hasText: MACHINE_NAME }).waitFor({ timeout: VIEW_TIMEOUT_MS });
  assert.equal(await page.locator(FRAME).count(), 0, 'the frame of a machine that went away is dropped');
  await page.screenshot({ path: `${shotPrefix}--unreachable.png` });
  machine.server = await machine.start();
  await page.locator(`${FRAME}[data-shown]`).waitFor({ timeout: VIEW_TIMEOUT_MS });
  await page.frameLocator(`${FRAME}[data-shown]`).locator('body[data-embed-view="session"]').waitFor({ timeout: VIEW_TIMEOUT_MS });
  if (!isPhone) await page.locator('.focus-rail-list .remote-session [tabindex="0"]').waitFor({ timeout: ACT_TIMEOUT_MS });
}

async function driveMachine(options: MachineFrameOptions, machine: RunningMachine): Promise<void> {
  const { page, isPhone, shotPrefix } = options;
  const frame = await openRemoteSession(page, isPhone);
  await verifyFrameIsClosedIn(page);
  await verifyTyping(page, frame, isPhone, machine.projectPath);
  await verifyPaste(page, machine.projectPath);
  await page.screenshot({ path: `${shotPrefix}--session.png` });
  await verifyTerminalCopy(page, frame, isPhone);
  await frame.locator(FRAME_TERMINAL_INPUT).first().focus();
  await page.keyboard.type('edit-shop');
  await page.keyboard.press('Enter');
  await verifyNestedFrameKeepsNoPath(frame);
  await verifyChanges(page, frame, isPhone, shotPrefix);
  await returnToMachineList(page, isPhone);
  const reopenedFrame = await openRemoteSession(page, isPhone);
  await verifyDrawnOnce(page, reopenedFrame, isPhone);
  if (isPhone) await verifyPhoneDisplay(page, reopenedFrame, shotPrefix);
  await verifyTrace(page, reopenedFrame, shotPrefix);
  await verifyDrawnOnce(page, reopenedFrame, false);
  if (!isPhone) await openRemoteSession(page, isPhone);
  await returnToMachineList(page, isPhone);
  await verifyAddSessionOnMachine({ page, isPhone, machineName: MACHINE_NAME, shotPrefix }, {
    pause: () => { machine.server.kill('SIGSTOP'); },
    resume: () => { machine.server.kill('SIGCONT'); },
    stop: () => stopServer(machine.server),
    start: async () => { machine.server = await machine.start(); },
  });
  await openRemoteSession(page, isPhone);
  await verifyUnreachable(page, isPhone, machine, shotPrefix);
}

export async function verifyMachineFrame(options: MachineFrameOptions): Promise<string> {
  const { page, isPhone, projectDirectory, shotPrefix } = options;
  const tempDirectory = path.resolve(projectDirectory, '..', '..');
  await page.screenshot({ path: `${shotPrefix}--home-session.png` });
  await returnToMachineList(page, isPhone);
  assert.equal(await page.locator('.machine-line, .remote-session, .remote-view').count(), 0, 'with no machine linked nothing of the feature is drawn');
  await page.screenshot({ path: `${shotPrefix}--no-machine.png` });
  await verifyPickerWithNoMachine(page, shotPrefix);
  const folder = path.join(tempDirectory, `machine-${isPhone ? 'phone' : 'desktop'}`);
  const machine = await startMachine(tempDirectory, folder);
  try {
    await runMachineCommand('add', MACHINE_NAME, new URL(machine.pairingLink).origin, machine.pairingLink);
    await driveMachine(options, machine);
    await runMachineCommand('remove', MACHINE_NAME);
    await pollFor('the frame of a removed machine is dropped', ACT_TIMEOUT_MS, async () => ((await page.locator(`${FRAME}, .remote-view[data-shown]`).count()) === 0 ? true : null));
  } finally {
    await stopServer(machine.server);
  }
  return 'a session of a second backend opened in one opaque frame, took typing and paste, copied out, opened Changes and Trace, drew one session list and one bar of each kind, started sessions from its own picker and from its project group, and followed the machine going away, coming back and being removed';
}
