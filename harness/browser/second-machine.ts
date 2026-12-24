import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { createPairingsStore } from '../../server/pairings-store.ts';
import { reserveFreePort } from '../../tests/helpers/http-server.ts';
import { createProject } from '../site-capture/isolated-glimmervoid.ts';
import { pollFor } from './review-changes.ts';

export const MACHINE_NAME = 'laptop';
export const SESSION_NAME = 'laptop shop';
export const NAMESAKE_NAME = 'laptop namesake';
export const NOTES_FILE_NAME = 'saved-notes.md';
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const BUILD_TIMEOUT_MS = 240_000;
const BOOT_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 10_000;
const runFile = promisify(execFile);

export interface RunningMachine {
  server: ChildProcess;
  projectPath: string;
  configPath: string;
  sessionId: string;
  pairingLink: string;
  isLinked: boolean;
  start: () => Promise<ChildProcess>;
  launch: { args: string[]; env: NodeJS.ProcessEnv };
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

async function startServer({ args, env }: RunningMachine['launch']): Promise<ChildProcess> {
  const server = spawn(process.execPath, args, { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [server.stdout, server.stderr]) stream?.on('data', (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-4000); });
  await pollFor('the second machine is listening', BOOT_TIMEOUT_MS, async () => {
    assert.equal(server.exitCode, null, `the second machine stopped while starting: ${output}`);
    return output.includes('machine server ready') ? true : null;
  });
  return server;
}

export async function stopServer(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => { server.once('exit', () => { resolve(); }); });
  server.kill('SIGTERM');
  const forcedStop = setTimeout(() => { server.kill('SIGKILL'); }, STOP_TIMEOUT_MS);
  await exited;
  clearTimeout(forcedStop);
}

interface MachineSessions {
  namesakeSessionId?: string;
  projectSettings?: { agent: string; dangerouslySkipPermissions?: boolean };
}

export async function startMachine(tempDirectory: string, folder: string, { namesakeSessionId, projectSettings = { agent: 'claude-code' } }: MachineSessions = {}): Promise<RunningMachine> {
  const projectPath = await createProject(folder, 'shop', path.join(REPO_ROOT, 'harness', 'site-capture', 'fixtures', 'demo', 'shop'));
  const [localPort, remotePort] = [await reserveFreePort(), await reserveFreePort()];
  const glimmervoidHome = path.join(folder, 'home');
  const configPath = path.join(glimmervoidHome, 'config.json');
  const userHome = path.join(folder, 'user-home');
  for (const directory of [glimmervoidHome, userHome]) fs.mkdirSync(directory, { recursive: true });
  const projectIds = [{ id: crypto.randomUUID(), name: SESSION_NAME }, ...(namesakeSessionId === undefined ? [] : [{ id: namesakeSessionId, name: NAMESAKE_NAME }])];
  fs.writeFileSync(configPath, JSON.stringify({
    port: localPort,
    remote: { port: remotePort },
    projects: projectIds.map(({ id, name }) => ({ id, name, path: projectPath, ...projectSettings })),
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
  const launch = { args: [path.join(import.meta.dirname, 'machine-server.ts'), await builtClientDirectory(tempDirectory), String(localPort)], env };
  const start = () => startServer(launch);
  const server = await start();
  const minted = createPairingsStore({ filePath: path.join(glimmervoidHome, 'pairings.json') }).mintPending({ name: 'home dashboard' });
  assert.ok(minted, 'the second machine mints a pairing link');
  return { server, projectPath, configPath, sessionId: projectIds[0].id, pairingLink: `http://127.0.0.1:${remotePort}/pair/${minted.token}`, isLinked: false, start, launch };
}

async function runMachineCommand(...commandWords: string[]): Promise<void> {
  await runFile(process.execPath, [path.join(REPO_ROOT, 'bin', 'glimmervoid.ts'), 'machine', ...commandWords], { cwd: REPO_ROOT, env: process.env, timeout: COMMAND_TIMEOUT_MS });
}

export async function worktreeFolders(projectPath: string): Promise<string[]> {
  const worktrees = await runFile('git', ['worktree', 'list', '--porcelain'], { cwd: projectPath });
  return worktrees.stdout.split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
}

export async function savedNotes(projectPath: string): Promise<string> {
  const folders = await worktreeFolders(projectPath);
  return folders.map((folder) => path.join(folder, NOTES_FILE_NAME)).filter((filePath) => fs.existsSync(filePath)).map((filePath) => fs.readFileSync(filePath, 'utf8')).join('');
}

export async function linkMachine(machine: RunningMachine): Promise<void> {
  await runMachineCommand('add', MACHINE_NAME, new URL(machine.pairingLink).origin, machine.pairingLink);
  machine.isLinked = true;
}

export async function unlinkMachine(machine: RunningMachine): Promise<void> {
  if (!machine.isLinked) return;
  machine.isLinked = false;
  await runMachineCommand('remove', MACHINE_NAME);
}
