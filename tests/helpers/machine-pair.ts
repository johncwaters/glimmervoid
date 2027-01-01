import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { text } from 'node:stream/consumers';
import { WebSocket, WebSocketServer } from 'ws';

import { OWNED_COMMAND_SPECS, parseCommand } from '../../server/core/cli-spec-core.ts';
import { runMachineCli } from '../../server/machines/machine-cli.ts';
import { hasHelperStoppedWithin } from '../../server/detached-helper.ts';
import { createPairingsStore } from '../../server/pairings-store.ts';
import { isTerminalKeeperRunning } from '../../session/terminal-keeper/keeper-client.ts';
import { MACHINE_LINK_BACK_ROUTE, MachineLinkBackRequest } from '../../shared/contracts/machine-link-back.ts';
import { MACHINE_LINK_PROTOCOL_VERSION, MachineListReply } from '../../shared/contracts/machines.ts';
import type { MachineLinkBackReply } from '../../shared/contracts/machine-link-back.ts';
import type { MachineChildFrame, MachineFeedFrame, ListedMachine, MachineInfo, SessionSummary } from '../../shared/contracts/machines.ts';
import { HOME_OWNER_KEEPER_FOLDER_NAME, TERMINAL_KEEPER_ADDRESS_FILE_NAME, TERMINAL_KEEPER_LOCK_FILE_NAME, TerminalKeeperAddress } from '../../shared/contracts/terminal-keeper.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './http-server.ts';
import type { Backend } from './lanes.ts';
import { waitFor } from './wait-for.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const BOOT_DEADLINE_MS = 60_000;
const KEEPER_STOP_DEADLINE_MS = 10_000;

interface Machine {
  folder: string;
  configPath: string;
  localPort: number;
  remotePort: number;
  relayPort: number;
}

interface LinkedPair {
  home: Machine;
  homeBackend: Backend;
  homeServers: Server[];
  remoteSockets: Set<Socket>;
  desktop: Machine;
  desktopProcess: ChildProcess;
  restoreEnvironment: () => void;
}

async function createMachine(folder: string, label: string, projectNames: string[], originByProjectName: Record<string, string> = {}): Promise<Machine> {
  const configPath = path.join(folder, 'config.json');
  const [localPort, remotePort, relayPort] = [await reserveFreePort(), await reserveFreePort(), await reserveFreePort()];
  const projects = projectNames.map((name) => {
    const projectPath = path.join(folder, 'projects', name);
    fs.mkdirSync(projectPath, { recursive: true });
    if (originByProjectName[name] !== undefined) for (const args of [['init', '-q'], ['remote', 'add', 'origin', originByProjectName[name]]]) execFileSync('git', args, { cwd: projectPath });
    return { id: `${label}-${name}`, name, path: projectPath };
  });
  fs.writeFileSync(configPath, JSON.stringify({ port: localPort, projects, repoRoots: [], remote: { port: remotePort, allowedOrigins: [`http://127.0.0.1:${relayPort}`] } }));
  return { folder, configPath, localPort, remotePort, relayPort };
}

function editConfig(machine: Machine, edit: (config: { projects: { id: string; name: string }[]; remote: Record<string, unknown>; machines?: Record<string, unknown>[] }) => void): void {
  const config = JSON.parse(fs.readFileSync(machine.configPath, 'utf8'));
  edit(config);
  fs.writeFileSync(machine.configPath, JSON.stringify(config, null, 2));
}

function environmentRestorer(...names: string[]): () => void {
  const previous = names.map((name): [string, string | undefined] => [name, process.env[name]]);
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      if (value !== undefined) process.env[name] = value;
    }
  };
}

async function startDesktopProcess(desktop: Machine): Promise<ChildProcess> {
  const env: NodeJS.ProcessEnv = { ...process.env, GLIMMERVOID_HOME: desktop.folder, GLIMMERVOID_CONFIG: desktop.configPath, GLIMMERVOID_TELEMETRY: '0', GLIMMERVOID_HEADLESS: '1', PATH: [path.join(desktop.folder, 'bin'), process.env.PATH].join(path.delimiter) };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.ts'), '--no-open'], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  await waitFor(() => {
    assert.equal(child.exitCode, null, `the desktop server exited early: ${output}`);
    return output.includes('Glimmervoid remote listener on') && output.includes('Headless on http://');
  }, 'the desktop server is listening', BOOT_DEADLINE_MS);
  return child;
}

async function stopDesktopProcess(child: ChildProcess, stopSignal: 'SIGKILL' | 'SIGTERM' = 'SIGKILL'): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
  child.kill(stopSignal);
  await exited;
}

async function endTerminalKeeper({ folder }: Pick<Machine, 'folder'>): Promise<void> {
  const stateDir = path.join(folder, 'terminal-keeper', HOME_OWNER_KEEPER_FOLDER_NAME);
  if (!await isTerminalKeeperRunning(stateDir)) return;
  const addressPath = path.join(stateDir, TERMINAL_KEEPER_ADDRESS_FILE_NAME);
  const hasStartedStopping = !fs.existsSync(addressPath);
  if (!hasStartedStopping) process.kill(TerminalKeeperAddress.parse(JSON.parse(fs.readFileSync(addressPath, 'utf8'))).pid, 'SIGTERM');
  assert.ok(await hasHelperStoppedWithin(path.join(stateDir, TERMINAL_KEEPER_LOCK_FILE_NAME), KEEPER_STOP_DEADLINE_MS), 'a killed machine leaves no keeper behind');
}

function remoteUrl(machine: Machine): string {
  return `http://127.0.0.1:${machine.remotePort}`;
}

function pairingsOf(machine: Machine) {
  return createPairingsStore({ filePath: path.join(machine.folder, 'pairings.json') });
}

function mintPairingLink(machine: Machine): string {
  const minted = pairingsOf(machine).mintPending({ name: 'linked machine' });
  assert.ok(minted, 'the machine minted a pairing link');
  return `${remoteUrl(machine)}/pair/${minted.token}`;
}

async function runMachine(testContext: TestContext, machine: Machine, ...commandWords: string[]): Promise<{ exitCode: number; output: string }> {
  const parsed = parseCommand(OWNED_COMMAND_SPECS.machine, commandWords);
  if (parsed.kind !== 'run') return { exitCode: 1, output: parsed.text };
  const previousPort = process.env.GLIMMERVOID_PORT;
  process.env.GLIMMERVOID_PORT = String(machine.localPort);
  const printed: string[] = [];
  const writers = (['log', 'error'] as const).map((method) => testContext.mock.method(console, method, (line: unknown) => { printed.push(String(line)); }));
  try {
    const exitCode = await runMachineCli(parsed);
    return { exitCode, output: printed.at(-1) ?? '' };
  } finally {
    for (const writer of writers) writer.mock.restore();
    if (previousPort === undefined) delete process.env.GLIMMERVOID_PORT;
    if (previousPort !== undefined) process.env.GLIMMERVOID_PORT = previousPort;
  }
}

async function listMachines(testContext: TestContext, machine: Machine): Promise<ListedMachine[]> {
  const listed = await runMachine(testContext, machine, 'list', '--json');
  assert.equal(listed.exitCode, 0, listed.output);
  return MachineListReply.parse(JSON.parse(listed.output)).machines;
}

function sessionNames(view: ListedMachine): string[] {
  return view.sessions.map((session) => session.name).sort();
}

function storedCredentials(machine: Machine): Record<string, { deviceCookie: string }> {
  return JSON.parse(fs.readFileSync(path.join(machine.folder, 'machine-links.json'), 'utf8'));
}

const FAKE_ROW: SessionSummary = { id: 'kept', name: 'kept', projectKey: 'key', repositoryKey: null, projectName: 'project', agent: 'codex', state: 'IDLE', needsOperator: false, unseenOutcome: null, alert: null, heldAskId: null, hasActiveAgents: false, lastWorkedAt: null, parentSessionId: null };

interface FakeMachineOptions {
  answerPage?: (request: http.IncomingMessage, response: http.ServerResponse) => void;
  answerLinkBack?: (offeredLink: string) => Promise<object>;
  frameGapMs?: number;
  infoAnswer?: Record<string, unknown>;
  infoStatus?: () => number;
  protocol?: number;
  row?: SessionSummary;
}

async function declineLinkBack(): Promise<MachineLinkBackReply> {
  return { isLinked: false, isFirstLinker: false, problem: null };
}

function replyToLinkBack(request: http.IncomingMessage, response: http.ServerResponse, answerLinkBack: (offeredLink: string) => Promise<object>): void {
  text(request)
    .then((body) => answerLinkBack(MachineLinkBackRequest.parse(JSON.parse(body)).offer?.pairingLink ?? ''))
    .then((reply) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply)))
    .catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
}

async function startFakeMachine(name: string, framesAfterSummary: (MachineChildFrame | MachineFeedFrame)[], { answerPage, answerLinkBack = declineLinkBack, frameGapMs = 0, infoAnswer, infoStatus = () => 200, protocol = MACHINE_LINK_PROTOCOL_VERSION, row = FAKE_ROW }: FakeMachineOptions) {
  const machineInfo: MachineInfo = { protocol, name, build: '1.0.0+fake', liveSessionCount: 1, memoryAvailableMb: null, nextSessionWakeAt: null };
  const alertRunId = randomUUID();
  const server = http.createServer((request, response) => {
    if (request.url?.startsWith('/pair/')) {
      response.writeHead(303, { 'set-cookie': 'glimmervoid_device=device.secret; Path=/', location: '/' }).end();
      return;
    }
    if (request.url === MACHINE_LINK_BACK_ROUTE) return replyToLinkBack(request, response, answerLinkBack);
    if (request.url !== '/machine-link/info' && answerPage !== undefined) return answerPage(request, response);
    response.writeHead(infoStatus(), { 'content-type': 'application/json' }).end(JSON.stringify(infoAnswer ?? machineInfo));
  });
  const feedServer = new WebSocketServer({ server, path: '/machine-link/feed' });
  feedServer.on('connection', (feed) => {
    const waitingFrames = [{ type: 'summary', info: machineInfo, sessions: [row], isPartial: false, latestAlertSequence: 0, alertRunId }, ...framesAfterSummary];
    const sendNext = (): void => {
      if (waitingFrames.length === 0 || feed.readyState !== WebSocket.OPEN) return;
      feed.send(JSON.stringify(waitingFrames.shift()));
      setTimeout(sendNext, frameGapMs);
    };
    sendNext();
  });
  const dropFeed = () => { for (const feed of feedServer.clients) feed.terminate(); };
  const sendFrame = (frame: MachineChildFrame) => { for (const feed of feedServer.clients) feed.send(JSON.stringify(frame)); };
  const url = `http://127.0.0.1:${await listenOnLoopback(server)}`;
  const close = async () => {
    dropFeed();
    await closeServer(server);
  };
  return { url, machineInfo, dropFeed, sendFrame, close };
}

async function linkFakeMachine(testContext: TestContext, home: Machine, name: string, framesAfterSummary: (MachineChildFrame | MachineFeedFrame)[], options: FakeMachineOptions = {}) {
  const fakeMachine = await startFakeMachine(name, framesAfterSummary, options);
  testContext.after(async () => {
    await runMachine(testContext, home, 'remove', name);
    await fakeMachine.close();
  });
  const added = await runMachine(testContext, home, 'add', name, fakeMachine.url, `${fakeMachine.url}/pair/token`);
  assert.equal(added.exitCode, 0, added.output);
  return fakeMachine;
}

export { createMachine, editConfig, endTerminalKeeper, environmentRestorer, FAKE_ROW, linkFakeMachine, listMachines, mintPairingLink, pairingsOf, remoteUrl, REPO_ROOT, runMachine, sessionNames, startDesktopProcess, stopDesktopProcess, storedCredentials };
export type { LinkedPair, Machine };
