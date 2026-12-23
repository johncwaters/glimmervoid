import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';

import { createBackend } from '../server/backend/backend.ts';
import { parseCommand, OWNED_COMMAND_SPECS } from '../server/core/cli-spec-core.ts';
import { sessionRosterOf } from '../public/focus-view/roster-groups-core.ts';
import { orderRoster } from '../public/attention-core.ts';
import { isRemoteRow, joinedRosterRows } from '../public/machines/machines-core.ts';
import { runMachineCli } from '../server/machines/machine-cli.ts';
import { createPairingsStore } from '../server/pairings-store.ts';
import type { ServerMessageOf } from '../shared/contracts/control-messages.ts';
import { MachineListReply } from '../shared/contracts/machines.ts';
import type { MachineFeedFrame, MachineView, SessionSummary } from '../shared/contracts/machines.ts';
import { dashboardClient, openRecordingSocket } from './helpers/dashboard-ws.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import type { Backend } from './helpers/lanes.ts';
import { waitFor, waitForFsWatchToArm } from './helpers/wait-for.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const BOOT_DEADLINE_MS = 60_000;
const LINK_DEADLINE_MS = 45_000;
const SHARED_ORIGIN = 'https://github.com/example/shared.git';

interface Machine {
  folder: string;
  configPath: string;
  localPort: number;
  remotePort: number;
}

interface LinkedPair {
  home: Machine;
  homeBackend: Backend;
  homeServers: Server[];
  desktop: Machine;
  desktopProcess: ChildProcess;
  restoreEnvironment: () => void;
}

const remoteSockets = new Set<Socket>();
const booted: { pair: LinkedPair | null } = { pair: null };

function linkedPair(): LinkedPair {
  if (booted.pair === null) throw new Error('the two machines were never booted');
  return booted.pair;
}

async function createMachine(label: string, projectNames: string[], originByProjectName: Record<string, string> = {}): Promise<Machine> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), `glimmervoid-machine-${label}-`));
  const configPath = path.join(folder, 'config.json');
  const [localPort, remotePort] = [await reserveFreePort(), await reserveFreePort()];
  const projects = projectNames.map((name) => {
    const projectPath = path.join(folder, 'projects', name);
    fs.mkdirSync(projectPath, { recursive: true });
    if (originByProjectName[name] !== undefined) for (const args of [['init', '-q'], ['remote', 'add', 'origin', originByProjectName[name]]]) execFileSync('git', args, { cwd: projectPath });
    return { id: `${label}-${name}`, name, path: projectPath };
  });
  fs.writeFileSync(configPath, JSON.stringify({ port: localPort, projects, repoRoots: [], remote: { port: remotePort } }));
  return { folder, configPath, localPort, remotePort };
}

function editConfig(machine: Machine, edit: (config: { projects: { id: string; name: string }[]; remote: Record<string, unknown>; machines?: Record<string, unknown>[] }) => void): void {
  const config = JSON.parse(fs.readFileSync(machine.configPath, 'utf8'));
  edit(config);
  fs.writeFileSync(machine.configPath, JSON.stringify(config, null, 2));
}

async function startDesktopProcess(desktop: Machine): Promise<ChildProcess> {
  const env: NodeJS.ProcessEnv = { ...process.env, GLIMMERVOID_HOME: desktop.folder, GLIMMERVOID_CONFIG: desktop.configPath, GLIMMERVOID_TELEMETRY: '0' };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server', 'index.ts'), '--no-open'], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  await waitFor(() => {
    assert.equal(child.exitCode, null, `the desktop server exited early: ${output}`);
    return output.includes('Glimmervoid remote listener on') && output.includes('Open http://');
  }, 'the desktop server is listening', BOOT_DEADLINE_MS);
  return child;
}

async function stopDesktopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
  child.kill('SIGKILL');
  await exited;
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

async function listMachines(testContext: TestContext, machine: Machine): Promise<MachineView[]> {
  const listed = await runMachine(testContext, machine, 'list', '--json');
  assert.equal(listed.exitCode, 0, listed.output);
  return MachineListReply.parse(JSON.parse(listed.output)).machines;
}

async function waitForMachine(testContext: TestContext, name: string, isExpected: (view: MachineView) => boolean, label: string, viewer = linkedPair().home): Promise<MachineView> {
  let latest: MachineView | undefined;
  await waitFor(async () => {
    latest = (await listMachines(testContext, viewer)).find((view) => view.entry.name === name);
    return latest !== undefined && isExpected(latest);
  }, label, LINK_DEADLINE_MS);
  assert.ok(latest);
  return latest;
}

function sessionNames(view: MachineView): string[] {
  return view.sessions.map((session) => session.name).sort();
}

type MachineFrame = ServerMessageOf<'home-repositories'> | ServerMessageOf<'machines-snapshot'> | ServerMessageOf<'machine-changed'> | ServerMessageOf<'machine-removed'>;

async function openDashboard(testContext: TestContext) {
  const { ws, received } = await openRecordingSocket<MachineFrame>(await dashboardClient(linkedPair().home.localPort), '/control');
  testContext.after(() => ws.terminate());
  const machineFrames = () => received.filter((frame) => frame.type.startsWith('machine'));
  const changes = () => machineFrames().filter((frame) => frame.type === 'machine-changed');
  const waitForFrame = (isExpected: (frame: MachineFrame) => boolean, label: string) => waitFor(() => machineFrames().some(isExpected), label, LINK_DEADLINE_MS);
  const waitForHeader = (state: string, reasonCode: string | null) => waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.state === state && (frame.machine.reason?.code ?? null) === reasonCode, `the dashboard shows ${state}`);
  return { received, machineFrames, changes, waitForFrame, waitForHeader };
}

function storedCredentials(machine: Machine): Record<string, { deviceCookie: string }> {
  return JSON.parse(fs.readFileSync(path.join(machine.folder, 'machine-links.json'), 'utf8'));
}

test.before(async () => {
  const home = await createMachine('home', ['laptop-notes'], { 'laptop-notes': SHARED_ORIGIN });
  const desktop = await createMachine('desktop', ['renderer', 'scratch'], { renderer: SHARED_ORIGIN.replace('shared', 'Shared') });
  const previous = { GLIMMERVOID_CONFIG: process.env.GLIMMERVOID_CONFIG, GLIMMERVOID_HOME: process.env.GLIMMERVOID_HOME };
  const desktopProcess = await startDesktopProcess(desktop);
  process.env.GLIMMERVOID_CONFIG = home.configPath;
  process.env.GLIMMERVOID_HOME = home.folder;
  const [localServer, remoteServer] = [http.createServer(), http.createServer()];
  const homeBackend = createBackend(localServer, { staticDir: path.join(REPO_ROOT, 'public') });
  localServer.on('request', homeBackend.app);
  await listenOnLoopback(localServer, home.localPort);
  homeBackend.remote.attach(remoteServer);
  remoteServer.on('connection', (socket) => {
    remoteSockets.add(socket);
    socket.once('close', () => { remoteSockets.delete(socket); });
  });
  await listenOnLoopback(remoteServer, home.remotePort);
  homeBackend.remote.markBound(home.remotePort);
  booted.pair = {
    home, homeBackend, homeServers: [localServer, remoteServer], desktop, desktopProcess,
    restoreEnvironment: () => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        if (value !== undefined) process.env[name] = value;
      }
    },
  };
  await waitForFsWatchToArm();
});

test.after(async () => {
  if (booted.pair === null) return;
  const { home, homeBackend, homeServers, desktop, desktopProcess, restoreEnvironment } = booted.pair;
  await stopDesktopProcess(desktopProcess);
  await settleBackendShutdown(homeBackend);
  for (const server of homeServers) {
    server.closeAllConnections();
    await closeServer(server);
  }
  restoreEnvironment();
  for (const { folder } of [home, desktop]) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

test('two machines link through a pairing and list each other\'s sessions', async (testContext) => {
  const { home, desktop } = linkedPair();
  const dashboard = await openDashboard(testContext);
  await waitFor(() => dashboard.received.some((frame) => String(frame.type) === 'snapshot'), 'the snapshot arrived');
  const pairingLink = mintPairingLink(desktop);
  assert.deepEqual(dashboard.machineFrames(), [], 'a dashboard hears nothing about machines while none is linked');
  const added = await runMachine(testContext, home, 'add', 'Desk Top', remoteUrl(desktop), pairingLink);
  assert.equal(added.exitCode, 0, added.output);
  await dashboard.waitForHeader('connected', null);

  const [desktopView] = await listMachines(testContext, home);
  assert.equal(desktopView.state, 'connected', desktopView.problem ?? '');
  assert.equal(desktopView.entry.id, 'desk-top');
  assert.deepEqual(sessionNames(desktopView), ['renderer', 'scratch']);
  assert.match(desktopView.info?.build ?? '', /^\d+\.\d+\.\d+\+/);
  const printedList = await runMachine(testContext, home, 'list');
  for (const expected of ['connected', desktopView.info?.build ?? '', 'link protocol 1', 'renderer']) assert.ok(printedList.output.includes(expected), `the list names ${expected}`);

  const { deviceCookie } = storedCredentials(home)['desk-top'];
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home.folder, 'machine-links.json')).mode & 0o777, 0o600);
  const secret = deviceCookie.split('.')[1];
  for (const seen of [added.output, printedList.output, JSON.stringify(desktopView), fs.readFileSync(home.configPath, 'utf8')]) assert.ok(!seen.includes(secret), 'the credential stays in its own file');

  const back = await runMachine(testContext, desktop, 'add', 'laptop', remoteUrl(home), mintPairingLink(home));
  assert.equal(back.exitCode, 0, back.output);
  assert.deepEqual(sessionNames((await listMachines(testContext, desktop))[0]), ['laptop-notes']);

  const reused = await runMachine(testContext, home, 'add', 'again', remoteUrl(desktop), pairingLink);
  assert.equal(reused.exitCode, 1);
  assert.match(reused.output, /already used, has expired/);
});

test('the link routes answer paired devices on the remote listener only', async () => {
  const { home, desktop } = linkedPair();
  const cookie = `glimmervoid_device=${storedCredentials(home)['desk-top'].deviceCookie}`;
  const infoStatus = async (port: number, headers: Record<string, string>) => (await fetch(`http://127.0.0.1:${port}/machine-link/info`, { headers })).status;
  assert.equal(await infoStatus(desktop.remotePort, { cookie }), 200);
  assert.equal(await infoStatus(desktop.remotePort, {}), 401);
  assert.equal(await infoStatus(desktop.localPort, { cookie }), 404);

  const isFeedOpened = (port: number, headers: Record<string, string>) => new Promise<boolean>((resolve) => {
    const feed = new WebSocket(`ws://127.0.0.1:${port}/machine-link/feed`, { headers });
    feed.on('open', () => { feed.terminate(); resolve(true); });
    feed.on('error', () => resolve(false));
  });
  assert.equal(await isFeedOpened(desktop.remotePort, { cookie }), true);
  assert.equal(await isFeedOpened(desktop.remotePort, {}), false);
  assert.equal(await isFeedOpened(desktop.localPort, { cookie }), false);

  assert.equal((await fetch(`http://127.0.0.1:${desktop.localPort}/linked-machines`)).status, 403, 'the registry needs the page token');
  assert.equal((await fetch(`http://127.0.0.1:${desktop.remotePort}/linked-machines`, { headers: { cookie } })).status, 403, 'a paired device cannot reach the registry');
});

test('a renamed and a removed session reach the other machine over the open feed', async (testContext) => {
  const { home, desktop } = linkedPair();
  const dashboard = await openDashboard(testContext);
  await dashboard.waitForFrame((frame) => frame.type === 'machines-snapshot', 'the linked machines were listed at connect');
  editConfig(desktop, (config) => {
    config.projects = config.projects.filter((project) => project.name !== 'scratch');
    config.projects[0].name = 'renderer-two';
  });
  const view = await waitForMachine(testContext, 'Desk Top', (candidate) => sessionNames(candidate).join() === 'renderer-two', 'the changed rows arrived');
  assert.equal(view.state, 'connected');
  await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.removedIds.length > 0, 'the removed row reached the dashboard');
  await waitFor(() => dashboard.changes().some(({ changed }) => changed.length > 0), 'the renamed row reached the dashboard', LINK_DEADLINE_MS);

  const [listed] = dashboard.machineFrames();
  assert.ok(listed.type === 'machines-snapshot');
  assert.deepEqual(listed.machines.map(({ machine }) => machine), [{ id: 'desk-top', name: 'Desk Top', state: 'connected', reason: null, isPartial: false }]);
  assert.deepEqual(listed.machines[0].sessions.map(({ name }) => name).sort(), ['renderer', 'scratch']);
  const changes = dashboard.changes();
  assert.deepEqual(changes.flatMap(({ changed }) => changed.map(({ name }) => name)), ['renderer-two'], 'only the renamed row crossed');
  assert.deepEqual(changes.flatMap(({ removedIds }) => removedIds), ['desktop-scratch']);
  const sent = JSON.stringify(dashboard.machineFrames());
  for (const withheld of [storedCredentials(home)['desk-top'].deviceCookie.split('.')[1], String(desktop.remotePort), '127.0.0.1', 'wakeCommand']) assert.ok(!sent.includes(withheld), `no frame carries ${withheld}`);
});

test('an unreachable machine keeps its last known sessions and reconnects by itself', async (testContext) => {
  const pair = linkedPair();
  const dashboard = await openDashboard(testContext);
  await stopDesktopProcess(pair.desktopProcess);
  const lost = await waitForMachine(testContext, 'Desk Top', (view) => view.state === 'unreachable' && /cannot be reached/.test(view.problem ?? ''), 'the machine shows as unreachable');
  assert.deepEqual(sessionNames(lost), ['renderer-two']);
  assert.ok(lost.info, 'its build stays known');
  await dashboard.waitForHeader('reconnecting', null);
  assert.deepEqual(dashboard.changes().flatMap(({ changed, removedIds }) => [...changed, ...removedIds]), [], 'the dashboard keeps the last known rows');

  pair.desktopProcess = await startDesktopProcess(pair.desktop);
  const back = await waitForMachine(testContext, 'Desk Top', (view) => view.state === 'connected', 'the link came back by itself');
  assert.equal(back.problem, null);
  assert.notEqual(back.info?.build, lost.info.build, 'another build of the same protocol links');
});

test('a session that returns to its state from before a dropped link still reaches the other machine', async (testContext) => {
  const { home, homeServers: [, remoteServer], desktop } = linkedPair();
  const renameHomeSession = (name: string) => editConfig(home, (config) => { config.projects[0].name = name; });
  const waitForName = (name: string) => waitForMachine(testContext, 'laptop', (view) => view.state === 'connected' && sessionNames(view).join() === name, `the desktop shows ${name}`, desktop);
  renameHomeSession('before-drop');
  await waitForName('before-drop');

  const closed = closeServer(remoteServer);
  for (const socket of remoteSockets) socket.destroy();
  await closed;
  await waitForMachine(testContext, 'laptop', (view) => view.state === 'unreachable', 'the desktop lost the link', desktop);
  renameHomeSession('while-dropped');
  await waitFor(() => linkedPair().homeBackend.getSession('home-laptop-notes')?.name === 'while-dropped', 'the home applied the rename', LINK_DEADLINE_MS);
  await listenOnLoopback(remoteServer, home.remotePort);
  await waitForName('while-dropped');
  renameHomeSession('before-drop');
  await waitForName('before-drop');
});

test('a machine on another link protocol shows as needing an update with both versions', async (testContext) => {
  const { home } = linkedPair();
  const newerMachine = http.createServer((request, response) => {
    if (request.url?.startsWith('/pair/')) {
      response.writeHead(303, { 'set-cookie': 'glimmervoid_device=device.secret; Path=/', location: '/' }).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ protocol: 2, build: '9.9.9+newer' }));
  });
  const port = await listenOnLoopback(newerMachine);
  testContext.after(() => closeServer(newerMachine));
  const dashboard = await openDashboard(testContext);
  const added = await runMachine(testContext, home, 'add', 'newer', `http://127.0.0.1:${port}`, `http://127.0.0.1:${port}/pair/token`);
  assert.equal(added.exitCode, 0, added.output);
  const view = (await listMachines(testContext, home)).find((candidate) => candidate.entry.name === 'newer');
  assert.equal(view?.state, 'incompatible');
  assert.match(view?.problem ?? '', /needs an update: it runs Glimmervoid 9\.9\.9\+newer \(link protocol 2\) and this machine runs \d+\.\d+\.\d+\+\w+ \(link protocol 1\)/);
  await dashboard.waitForHeader('needs-update', 'update-this-machine');
  assert.equal((await runMachine(testContext, home, 'remove', 'newer')).exitCode, 0);
  await dashboard.waitForFrame((frame) => frame.type === 'machine-removed' && frame.id === 'newer', 'the dashboard drops the removed machine');
});

async function linkFakeMachine(testContext: TestContext, name: string, framesAfterSummary: MachineFeedFrame[], row: SessionSummary, frameGapMs = 0): Promise<void> {
  const { home } = linkedPair();
  const machineInfo = { protocol: 1, name, build: '1.0.0+fake', liveSessionCount: 1, memoryAvailableMb: null, nextSessionWakeAt: null };
  const fakeMachine = http.createServer((request, response) => {
    const isPairing = request.url?.startsWith('/pair/') ?? false;
    response.writeHead(isPairing ? 303 : 200, isPairing ? { 'set-cookie': 'glimmervoid_device=device.secret; Path=/', location: '/' } : { 'content-type': 'application/json' }).end(isPairing ? undefined : JSON.stringify(machineInfo));
  });
  const feedServer = new WebSocketServer({ server: fakeMachine, path: '/machine-link/feed' });
  feedServer.on('connection', (feed) => {
    const frames = [{ type: 'summary', info: machineInfo, sessions: [row], isPartial: false }, ...framesAfterSummary];
    for (const [index, frame] of frames.entries()) setTimeout(() => feed.send(JSON.stringify(frame)), index * frameGapMs);
  });
  const port = await listenOnLoopback(fakeMachine);
  testContext.after(async () => {
    await runMachine(testContext, home, 'remove', name);
    for (const feed of feedServer.clients) feed.terminate();
    await closeServer(fakeMachine);
  });
  const added = await runMachine(testContext, home, 'add', name, `http://127.0.0.1:${port}`, `http://127.0.0.1:${port}/pair/token`);
  assert.equal(added.exitCode, 0, added.output);
}

test('a machine that sends more than an honest one does is refused, and an honest one never sends that much', async (testContext) => {
  const { home, desktop } = linkedPair();
  const dashboard = await openDashboard(testContext);
  const row: SessionSummary = { id: 'kept', name: 'kept', projectKey: 'key', repositoryKey: null, projectName: 'project', agent: 'codex', state: 'IDLE', needsOperator: false, unseenOutcome: null, taskTitle: null, lastWorkedAt: null, parentSessionId: null };
  const rowsFrame = (changed: SessionSummary[]): MachineFeedFrame => ({ type: 'rows', changed, removedIds: [] });
  const batchOfRows = (batch: number) => rowsFrame(Array.from({ length: 150 }, (_, index) => ({ ...row, id: `row-${batch}-${index}` })));
  const framesByMachineName: Record<string, MachineFeedFrame[]> = {
    'long-title': [rowsFrame([{ ...row, taskTitle: 'x'.repeat(500_000) }])],
    'huge-frame': [rowsFrame([{ ...row, taskTitle: 'x'.repeat(5_000_000) }])],
    'many-rows': [batchOfRows(1), batchOfRows(2)],
  };
  for (const [name, frames] of Object.entries(framesByMachineName)) {
    await linkFakeMachine(testContext, name, frames, row);
    await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.id === name && frame.machine.reason?.code === 'not-understood', `${name} is refused`);
    const view = (await listMachines(testContext, home)).find((candidate) => candidate.entry.name === name);
    assert.ok(view?.sessions.some(({ id }) => id === 'kept') && view.sessions.length <= 200, 'the last known rows stay, within the cap');
  }
  assert.ok(dashboard.machineFrames().every((frame) => JSON.stringify(frame).length < 100_000), 'no oversized text reached the dashboard');

  const { projects: savedProjects } = JSON.parse(fs.readFileSync(desktop.configPath, 'utf8'));
  editConfig(desktop, (config) => {
    config.projects[0].name = 'n'.repeat(300);
    config.projects.push(...Array.from({ length: 205 }, (_, index) => ({ ...config.projects[0], id: `extra-${index}`, name: `extra-${index}` })));
  });
  const full = await waitForMachine(testContext, 'Desk Top', (view) => view.sessions.length === 200, 'the desktop sends as many rows as the feed holds');
  assert.equal(full.state, 'connected', full.problem ?? '');
  assert.ok(full.isPartial, 'a cut list says so');
  assert.ok(sessionNames(full).every((name) => name.length <= 64), 'a long name is cut before it is sent');
  editConfig(desktop, (config) => { config.projects = savedProjects; });
  await waitForMachine(testContext, 'Desk Top', (view) => view.state === 'connected' && view.sessions.length === savedProjects.length && !view.isPartial, 'the whole list is back once it fits');
});

test('a row sits with its parent on the other machine, else with its repository, else alone, and an id a machine picks hides no other row', async (testContext) => {
  const row: SessionSummary = { id: 'child', name: 'child', projectKey: 'key', repositoryKey: null, projectName: 'elsewhere', agent: 'codex', state: 'IDLE', needsOperator: false, unseenOutcome: null, taskTitle: null, lastWorkedAt: null, parentSessionId: 'home-laptop-notes' };
  await linkFakeMachine(testContext, 'helper', [{ type: 'rows', changed: [{ ...row, id: 'alone', parentSessionId: null }, { ...row, id: 'home-laptop-notes' }, { ...row, id: 'desktop-renderer' }, { ...row, id: 'closed-parent', parentSessionId: 'home-orphan' }], removedIds: [] }], row);
  let listed: ServerMessageOf<'machines-snapshot'> | null = null;
  await waitFor(async () => {
    const dashboard = await openDashboard(testContext);
    await dashboard.waitForFrame((frame) => frame.type === 'machines-snapshot', 'the snapshot lists the machines');
    listed = dashboard.machineFrames().find((frame) => frame.type === 'machines-snapshot') ?? null;
    const sessions = listed?.machines.flatMap((machine) => machine.sessions) ?? [];
    return listed?.homeRepositories.length === 1 && sessions.some(({ id }) => id === 'alone') && sessions.some(({ repositoryKey }) => repositoryKey === 'example/shared');
  }, 'the snapshot names every repository', LINK_DEADLINE_MS);
  const { machines, homeRepositories } = (listed as ServerMessageOf<'machines-snapshot'> | null) ?? assert.fail('no snapshot arrived');

  const homePath = path.join(linkedPair().home.folder, 'projects', 'laptop-notes');
  const homeRows = [{ id: 'home-laptop-notes', ownerId: null }, { id: 'home-orphan', ownerId: 'closed-parent' }];
  const roster = sessionRosterOf({
    rowsInSavedOrder: orderRoster(joinedRosterRows(homeRows, machines)),
    projectOf: (listedRow) => (isRemoteRow(listedRow) ? null : homePath),
    linked: { homeRepositories, remotePlaceOf: (listedRow) => (isRemoteRow(listedRow) ? listedRow.place : null) },
    boardSplits: {},
    shellSplits: {},
  });
  assert.equal(roster.groupKeyBySessionId.get('remote:helper:child'), homePath, 'the child joins its parent');
  assert.equal(roster.groupKeyBySessionId.get('remote:desk-top:desktop-renderer'), homePath, 'one repository is one group');
  assert.equal(roster.groupKeyBySessionId.get('remote:helper:alone'), 'helper:key');
  const sentRowIds = machines.flatMap(({ machine, sessions }) => sessions.map(({ id }) => `remote:${machine.id}:${id}`));
  assert.deepEqual(roster.order.map(({ id }) => id).sort(), [...homeRows.map(({ id }) => id), ...sentRowIds].sort(), 'every row is listed once');
});

test('changes a machine sends fast reach the dashboard at a bounded rate, the last one included', async (testContext) => {
  const dashboard = await openDashboard(testContext);
  const row: SessionSummary = { id: 'busy', name: 'busy-0', projectKey: 'key', repositoryKey: null, projectName: 'project', agent: 'codex', state: 'RUNNING', needsOperator: false, unseenOutcome: null, taskTitle: null, lastWorkedAt: null, parentSessionId: null };
  const renames = Array.from({ length: 200 }, (_, index): MachineFeedFrame => ({ type: 'rows', changed: [{ ...row, name: `busy-${index + 1}` }], removedIds: [] }));
  const startedAtMs = performance.now();
  await linkFakeMachine(testContext, 'fast-sender', renames, row, 5);
  await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.changed.some(({ name }) => name === 'busy-200'), 'the last change arrived');
  const elapsedSeconds = Math.ceil((performance.now() - startedAtMs) / 1000);
  const relayedCount = dashboard.changes().filter(({ machine }) => machine.id === 'fast-sender').length;
  assert.ok(relayedCount <= elapsedSeconds + 1, `${relayedCount} frames reached the dashboard in ${elapsedSeconds} s`);
});

test('a hand edit of a machine entry or of the projects applies without a restart', async (testContext) => {
  const { home } = linkedPair();
  const dashboard = await openDashboard(testContext);
  editConfig(home, (config) => { Object.assign(config.machines?.[0] ?? {}, { name: 'studio', wakeCommand: ['true'], wakeDeadlineSeconds: 30 }); });
  const view = await waitForMachine(testContext, 'studio', () => true, 'the renamed entry is listed');
  await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.name === 'studio', 'the dashboard shows the new name');
  assert.deepEqual(view.entry.wakeCommand, ['true']);
  assert.equal(view.state, 'connected', 'the open link is kept');

  const added = await createMachine('added', ['later'], { later: 'https://github.com/example/later.git' });
  testContext.after(() => fs.rmSync(added.folder, { recursive: true, force: true }));
  const laterPath = path.join(added.folder, 'projects', 'later');
  editConfig(home, (config) => { Object.assign(config.projects, { [config.projects.length]: { id: 'home-later', name: 'later', path: laterPath } }); });
  await waitFor(() => dashboard.received.some((frame) => frame.type === 'home-repositories' && frame.homeRepositories.some(({ repositoryKey }) => repositoryKey === 'example/later')), 'the new project names its repository', LINK_DEADLINE_MS);
});

test('a machine whose entry was deleted while the server was stopped loses its credential at the next start', async (testContext) => {
  const pair = linkedPair();
  const { desktop } = pair;
  await waitForMachine(testContext, 'laptop', () => true, 'the desktop still links the laptop', desktop);
  await stopDesktopProcess(pair.desktopProcess);
  const { laptop } = storedCredentials(desktop);
  assert.ok(laptop, 'the stopped desktop holds the laptop credential');
  const otherConfigPath = path.join(desktop.folder, 'config-trial.json');
  fs.writeFileSync(otherConfigPath, JSON.stringify({ port: desktop.localPort, projects: [], repoRoots: [], remote: { port: desktop.remotePort } }));
  pair.desktopProcess = await startDesktopProcess({ ...desktop, configPath: otherConfigPath });
  await stopDesktopProcess(pair.desktopProcess);
  assert.deepEqual(storedCredentials(desktop), { laptop }, 'a start on another config file in the folder keeps it');

  fs.writeFileSync(path.join(desktop.folder, 'machine-links.json'), JSON.stringify({ laptop, tower: laptop }), { mode: 0o600 });
  editConfig(desktop, (config) => { config.machines = [{ id: 'tower', name: 'tower', url: config.machines?.[0].url }]; });

  pair.desktopProcess = await startDesktopProcess(desktop);
  assert.deepEqual(storedCredentials(desktop), { tower: laptop });
});

test('a refusal the operator must act on is named, and removing drops the credential', async (testContext) => {
  const pair = linkedPair();
  assert.equal((await runMachine(testContext, pair.home, 'remove', 'studio')).exitCode, 0);
  const relinked = await runMachine(testContext, pair.home, 'add', 'studio', remoteUrl(pair.desktop), mintPairingLink(pair.desktop));
  assert.equal(relinked.exitCode, 0, relinked.output);
  const dashboard = await openDashboard(testContext);
  await stopDesktopProcess(pair.desktopProcess);
  editConfig(pair.desktop, (config) => { config.remote.ownerLogin = 'owner@example.test'; });
  pair.desktopProcess = await startDesktopProcess(pair.desktop);
  await waitForMachine(testContext, 'studio', (view) => /only answers its owner's Tailscale login/.test(view.problem ?? ''), 'the owner mismatch is named');
  await dashboard.waitForHeader('unreachable', 'not-owner');

  await stopDesktopProcess(pair.desktopProcess);
  editConfig(pair.desktop, (config) => { delete config.remote.ownerLogin; });
  pair.desktopProcess = await startDesktopProcess(pair.desktop);
  await waitForMachine(testContext, 'studio', (view) => view.state === 'connected', 'the link is back');
  for (const device of pairingsOf(pair.desktop).listDevices()) assert.ok(pairingsOf(pair.desktop).revokeDevice(device.id).ok);
  const revoked = await waitForMachine(testContext, 'studio', (view) => /no longer accepts this pairing/.test(view.problem ?? ''), 'the revoked pairing closed the open feed and is named');
  assert.equal(revoked.state, 'unreachable');
  await dashboard.waitForHeader('unreachable', 'pairing-lost');

  const removed = await runMachine(testContext, pair.home, 'remove', 'studio');
  assert.equal(removed.exitCode, 0, removed.output);
  assert.deepEqual(await listMachines(testContext, pair.home), []);
  assert.deepEqual(storedCredentials(pair.home), {});
});
