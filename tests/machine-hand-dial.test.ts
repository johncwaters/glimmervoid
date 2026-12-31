import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

import { createBackend } from '../server/backend/backend.ts';
import { OWNED_COMMAND_SPECS, parseCommand } from '../server/core/cli-spec-core.ts';
import { HAND_LINKS_FILENAME } from '../server/core/glimmervoid-state-core.ts';
import { createHandClient } from '../server/machines/hand-client.ts';
import { HAND_LINK_MIN_PROTOCOL, HAND_LINK_WIRE_PROFILE, LINKED_MACHINES_MAX, MACHINE_CHILDREN_ROUTE, MACHINE_CHILD_SYNC_SUFFIX, MACHINE_HAND_ROUTE, MACHINE_INFO_ROUTE, MACHINE_LINK_PROTOCOL_VERSION, MACHINE_SESSIONS_ROUTE, SESSION_REPLY_PATH_SUFFIX } from '../shared/contracts/machines.ts';
import type { HandWireFrame, MachineInfo } from '../shared/contracts/machines.ts';
import { AgentReadReply } from '../shared/contracts/session.ts';
import { git } from './helpers/git-fixture.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import type { Backend } from './helpers/lanes.ts';
import { LINK_DEADLINE_MS, openDashboard, openViewer } from './helpers/machine-frames.ts';
import { createMachine, endTerminalKeeper, environmentRestorer, listMachines, mintPairingLink, pairingsOf, remoteUrl, REPO_ROOT, runMachine } from './helpers/machine-pair.ts';
import type { Machine } from './helpers/machine-pair.ts';
import { installFakeClaude, QUESTION, runningParent, verbsOf, waitDescribing } from './helpers/placed-children.ts';
import { waitFor, waitForFsWatchToArm } from './helpers/wait-for.ts';

const SHARED_ORIGIN = 'git@github.com:example/Shared.git';

interface HomeHarness {
  home: Machine;
  homeBackend: Backend;
  homeServers: Server[];
  remoteSockets: Set<Socket>;
  bareDir: string;
  originMainSha: string;
  restoreEnvironment: () => void;
}

const booted: { harness: HomeHarness | null } = { harness: null };

function homeHarness(): HomeHarness {
  if (booted.harness === null) throw new Error('home harness was never booted');
  return booted.harness;
}

function seedSharedOrigin(homeFolder: string, projectDirs: readonly string[]): { bareDir: string; originMainSha: string } {
  const bareDir = path.join(homeFolder, 'origin.git').replaceAll(path.sep, '/');
  const seedDir = path.join(homeFolder, 'seed');
  git(['init', '-q', '--bare', '-b', 'main', bareDir]);
  git(['init', '-q', '-b', 'main', seedDir]);
  fs.writeFileSync(path.join(seedDir, 'README.md'), 'shared seed\n');
  git(['add', '.'], seedDir);
  git(['commit', '-q', '-m', 'seed commit'], seedDir);
  git(['push', '-q', bareDir, 'main'], seedDir);
  const originMainSha = git(['rev-parse', 'HEAD'], seedDir).trim();
  const sshShim = path.join(homeFolder, 'ssh-to-origin.sh');
  fs.writeFileSync(sshShim, `#!/bin/sh\nfor word in "$@"; do last=$word; done\ncase "$last" in\n  git-upload-pack*) exec git-upload-pack '${bareDir}' ;;\nesac\nexit 1\n`, { mode: 0o755 });
  git(['config', '--global', 'core.sshCommand', sshShim.replaceAll(path.sep, '/')]);
  for (const projectDir of projectDirs) {
    git(['remote', 'set-url', 'origin', SHARED_ORIGIN], projectDir);
    git(['fetch', '-q', 'origin'], projectDir);
    git(['checkout', '-q', '-B', 'main', 'origin/main'], projectDir);
    git(['remote', 'set-head', 'origin', 'main'], projectDir);
  }
  return { bareDir, originMainSha };
}

async function bootHomeHarness(): Promise<HomeHarness> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hand-home-'));
  const home = await createMachine(folder, 'home', ['laptop-notes'], { 'laptop-notes': SHARED_ORIGIN });
  const { bareDir, originMainSha } = seedSharedOrigin(folder, [path.join(folder, 'projects', 'laptop-notes')]);
  const restoreEnvironment = environmentRestorer('GLIMMERVOID_CONFIG', 'GLIMMERVOID_HOME');
  process.env.GLIMMERVOID_CONFIG = home.configPath;
  process.env.GLIMMERVOID_HOME = home.folder;
  const [localServer, remoteServer] = [http.createServer(), http.createServer()];
  const remoteSockets = new Set<Socket>();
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
  await waitForFsWatchToArm();
  return { home, homeBackend, homeServers: [localServer, remoteServer], remoteSockets, bareDir, originMainSha, restoreEnvironment };
}

async function createHandMachine(label: string, homeFolder: string): Promise<Machine> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), `glimmervoid-hand-${label}-`));
  const hand = await createMachine(folder, label, ['renderer'], { renderer: SHARED_ORIGIN });
  const projectDir = path.join(folder, 'projects', 'renderer');
  git(['fetch', '-q', 'origin'], projectDir);
  git(['checkout', '-q', '-B', 'main', 'origin/main'], projectDir);
  git(['remote', 'set-head', 'origin', 'main'], projectDir);
  assert.ok(fs.existsSync(path.join(homeFolder, 'origin.git')));
  return hand;
}

function startHandDialProcess(hand: Machine, args: readonly string[]): { process: ChildProcess; output: () => string; stop: () => Promise<number | null> } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GLIMMERVOID_HOME: hand.folder,
    GLIMMERVOID_CONFIG: hand.configPath,
    GLIMMERVOID_TELEMETRY: '0',
    PATH: [path.join(hand.folder, 'bin'), process.env.PATH].join(path.delimiter),
  };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'bin', 'glimmervoid.ts'), 'machine', 'dial', ...args], {
    cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let combinedOutput = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk: Buffer) => { combinedOutput += chunk.toString('utf8'); });
  const exited = new Promise<number | null>((resolve) => { child.once('exit', (code) => resolve(code)); });
  return {
    process: child,
    output: () => combinedOutput,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      return exited;
    },
  };
}

async function redeemDeviceCookie(home: Machine): Promise<{ cookieHeader: string; deviceId: string }> {
  const link = mintPairingLink(home);
  const token = link.split('/pair/')[1];
  const response = await fetch(`${remoteUrl(home)}/pair/${encodeURIComponent(token)}`, { redirect: 'manual' });
  const setCookie = response.headers.getSetCookie().find((entry) => entry.startsWith('glimmervoid_device=')) ?? '';
  const cookieValue = setCookie.split(';')[0].slice('glimmervoid_device='.length);
  return { cookieHeader: `glimmervoid_device=${cookieValue}`, deviceId: cookieValue.split('.')[0] };
}

function sampleMachineInfo(name: string, protocol = MACHINE_LINK_PROTOCOL_VERSION): MachineInfo {
  return { protocol, name, build: '0.77.1+handtest', liveSessionCount: 0, memoryAvailableMb: 2048, nextSessionWakeAt: null };
}

function openRawHandSocket(port: number, cookieHeader?: string): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, cookieHeader ? { headers: { cookie: cookieHeader } } : {});
}

function nextSocketFrame(socket: WebSocket): Promise<HandWireFrame> {
  return new Promise((resolve, reject) => {
    const onMessage = (rawBytes: Buffer | ArrayBuffer | Buffer[]): void => {
      socket.off('close', onClose);
      const text = Buffer.isBuffer(rawBytes)
        ? rawBytes.toString('utf8')
        : (rawBytes instanceof ArrayBuffer ? Buffer.from(rawBytes) : Buffer.concat(rawBytes)).toString('utf8');
      resolve(JSON.parse(text) as HandWireFrame);
    };
    const onClose = (code: number): void => {
      socket.off('message', onMessage);
      reject(new Error(`socket closed with ${code} before next frame`));
    };
    socket.once('message', onMessage);
    socket.once('close', onClose);
  });
}

function waitSocketStatus(socket: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    let isSettled = false;
    socket.once('unexpected-response', (_request: http.ClientRequest, response: http.IncomingMessage) => {
      isSettled = true;
      resolve(response.statusCode ?? 0);
    });
    socket.once('open', () => {
      isSettled = true;
      socket.close();
      reject(new Error('expected refusal, got open'));
    });
    socket.once('error', (socketError: Error) => {
      if (!isSettled) reject(socketError);
    });
  });
}

function readMachinesList(body: unknown): [string, string][] {
  if (typeof body !== 'object' || body === null || !('machines' in body) || !Array.isArray(body.machines)) return [];
  return body.machines.flatMap((entry: unknown): [string, string][] => (
    typeof entry === 'object' && entry !== null && 'name' in entry && 'state' in entry && typeof entry.name === 'string' && typeof entry.state === 'string'
      ? [[entry.name, entry.state]]
      : []
  ));
}

function readSpawnedSessionId(body: unknown): string {
  if (typeof body === 'object' && body !== null && 'sessionId' in body && typeof body.sessionId === 'string') return body.sessionId;
  return assert.fail(`missing sessionId in ${JSON.stringify(body)}`);
}

async function openAndSendHello(port: number, cookieHeader: string, frame: Extract<HandWireFrame, { type: 'hello' }>): Promise<{ socket: WebSocket; reply: HandWireFrame }> {
  const socket = openRawHandSocket(port, cookieHeader);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  socket.send(JSON.stringify(frame));
  return { socket, reply: await nextSocketFrame(socket) };
}

test.before(async () => { booted.harness = await bootHomeHarness(); });
test.after(async () => {
  const harness = booted.harness;
  if (harness === null) return;
  await settleBackendShutdown(harness.homeBackend);
  for (const server of harness.homeServers) {
    server.closeAllConnections();
    await closeServer(server);
  }
  harness.restoreEnvironment();
  fs.rmSync(harness.home.folder, { recursive: true, force: true, maxRetries: 5 });
});

test('glimmervoid machine dial connects behind NAT, routes spawn/send/answer/close with chunked WIP sync, and reconnects from saved 0600 store', async (testContext) => {
  const { home, homeBackend } = homeHarness();
  const hand = await createHandMachine('worker', home.folder);
  const agentLogPath = installFakeClaude(hand);
  const agentLog = () => (fs.existsSync(agentLogPath) ? fs.readFileSync(agentLogPath, 'utf8') : '');
  const pairingLink = mintPairingLink(home);
  const firstRun = startHandDialProcess(hand, ['GPU Hand', remoteUrl(home), pairingLink]);
  testContext.after(async () => {
    await firstRun.stop();
    await endTerminalKeeper(hand);
    fs.rmSync(hand.folder, { recursive: true, force: true, maxRetries: 5 });
  });

  await waitDescribing(
    async () => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'gpu-hand' && entry.url === null && state === 'connected'),
    () => `GPU Hand connected; hand output: ${firstRun.output()}`,
  );

  const listTable = await runMachine(testContext, home, 'list');
  assert.equal(listTable.exitCode, 0, listTable.output);
  assert.match(listTable.output, /dialed in/);
  const removeAttempt = await runMachine(testContext, home, 'remove', 'GPU Hand');
  assert.equal(removeAttempt.exitCode, 1);
  assert.match(removeAttempt.output, /glimmervoid pair --revoke/);

  const handStorePath = path.join(hand.folder, HAND_LINKS_FILENAME);
  assert.equal(fs.existsSync(handStorePath), true, 'non-ephemeral dial saves hand-links.json');
  assert.equal(fs.statSync(handStorePath).mode & 0o777, 0o600, 'hand-links.json has 0600 permissions');

  const dashboard = await openDashboard(testContext, home.localPort);
  const viewer = await openViewer(testContext, home.localPort, null);
  const framePathReply = await viewer.askForPath('gpu-hand');
  assert.equal(framePathReply.ok, false, 'dialed-in hands must never open dashboard proxy frames');
  await waitDescribing(
    () => dashboard.changes().some(({ machine }) => machine.id === 'gpu-hand' && machine.canOpenFrame === false),
    () => 'dashboard received canOpenFrame=false for gpu-hand',
  );

  const tokenPayload = await (await fetch(`http://127.0.0.1:${home.localPort}/control-token`)).json() as { token: string };
  const legacyCliResponse = await fetch(`http://127.0.0.1:${home.localPort}/linked-machines?v=2`, { headers: { 'x-glimmervoid-page-token': tokenPayload.token } });
  const legacyCliBody = await legacyCliResponse.json() as { machines: Array<{ entry: { url: string | null } }> };
  assert.equal(legacyCliResponse.status, 200);
  assert.equal(legacyCliBody.machines.some(({ entry }) => entry.url === null), false, 'legacy v2 CLI never receives null-URL hands');

  const { parent } = runningParent({ homeBackend }, testContext);
  const post = verbsOf(parent, { homeBackend });
  const machinesReply = await post('machines', {});
  assert.deepEqual(readMachinesList(machinesReply.body), [['GPU Hand', 'connected']]);

  const parentDir = parent.path;
  fs.writeFileSync(path.join(parentDir, 'committed-hand.txt'), 'unpushed commit for hand\n');
  git(['add', 'committed-hand.txt'], parentDir);
  git(['commit', '-q', '-m', 'unpushed hand commit'], parentDir);
  const unpushedHeadSha = git(['rev-parse', 'HEAD'], parentDir).trim();
  const largePayload = crypto.randomBytes(160 * 1024);
  assert.ok(largePayload.length > HAND_LINK_WIRE_PROFILE.chunkBytes * 2, 'incompressible dirty payload spans multiple 64 KiB chunks');
  fs.writeFileSync(path.join(parentDir, 'large-dirty.bin'), largePayload);
  fs.writeFileSync(path.join(parentDir, '.env'), 'HAND_SECRET=never\n');

  const spawned = await post('spawn', { prompt: 'Build over hand', name: 'hand-worker', machine: 'GPU Hand' });
  assert.equal(spawned.status, 200, `${JSON.stringify(spawned.body)} ${firstRun.output()}`);
  const childId = readSpawnedSessionId(spawned.body);
  await waitDescribing(() => agentLog().includes('"cwd"'), () => `hand child launched: ${agentLog()}`);
  const cwdLine = agentLog().split('\n').find((line) => line.includes('"cwd"')) ?? assert.fail('missing cwd line');
  const childCwd = (JSON.parse(cwdLine) as { cwd: string }).cwd;
  assert.equal(git(['rev-parse', 'HEAD'], childCwd).trim(), unpushedHeadSha, `spawn body=${JSON.stringify(spawned.body)} hand output=${firstRun.output()}`);
  assert.deepEqual(fs.readFileSync(path.join(childCwd, 'large-dirty.bin')), largePayload);
  assert.equal(fs.existsSync(path.join(childCwd, '.env')), false);

  let readText = '';
  await waitDescribing(async () => {
    const readResponse = await post('read', { child: 'hand-worker agent' });
    readText += AgentReadReply.parse(readResponse.body).channels.flatMap(({ entries }) => entries.map(({ text }) => text)).join('\n');
    return readText.includes(QUESTION);
  }, () => `hand child asked question; read=${readText} log=${agentLog()}`);
  const askId = new RegExp(`${childId} ([\\w-]{8,})`).exec(readText)?.[1] ?? assert.fail(readText);
  assert.deepEqual((await post('answer', { child: 'hand-worker agent', ask: askId, answers: { [QUESTION]: 'sqlite' } })).body, { ok: true });
  await waitDescribing(() => agentLog().includes('answered') && agentLog().includes('sqlite'), () => `hand answered: ${agentLog()}`);
  assert.deepEqual((await post('send', { words: ['hand-worker agent', 'keep going'] })).body, { ok: true });
  await waitDescribing(() => agentLog().includes('typed'), () => `hand woken: ${agentLog()}`);
  assert.deepEqual((await post('close', { child: 'hand-worker agent', discard: true })).body, { ok: true, closed: childId });

  await firstRun.stop();
  await waitFor(
    async () => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'gpu-hand' && state === 'unreachable'),
    'GPU Hand entered reconnect grace instead of dropping immediately',
    LINK_DEADLINE_MS,
  );

  const reconnectRun = startHandDialProcess(hand, ['GPU Hand', remoteUrl(home)]);
  testContext.after(async () => { await reconnectRun.stop(); });
  await waitDescribing(
    async () => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'gpu-hand' && state === 'connected'),
    () => `GPU Hand reconnected from saved hand-links.json; output: ${reconnectRun.output()}`,
  );
  const pairedDevice = pairingsOf(home).listDevices().at(-1) ?? assert.fail('missing GPU Hand pairing');
  assert.equal(pairingsOf(home).revokeDevice(pairedDevice.id).ok, true);
  await waitFor(async () => !(await listMachines(testContext, home)).some(({ entry }) => entry.id === 'gpu-hand'), 'GPU Hand removed on pairing revoke', LINK_DEADLINE_MS);
  await reconnectRun.stop();
});

test('--ephemeral writes zero credentials to disk and pair --revoke immediately disconnects the hand', async (testContext) => {
  const { home } = homeHarness();
  const ephemeralHand = await createHandMachine('ephemeral', home.folder);
  const pairingLink = mintPairingLink(home);
  const dialRun = startHandDialProcess(ephemeralHand, ['Ephemeral Box', remoteUrl(home), pairingLink, '--ephemeral']);
  testContext.after(async () => {
    await dialRun.stop();
    await endTerminalKeeper(ephemeralHand);
    fs.rmSync(ephemeralHand.folder, { recursive: true, force: true, maxRetries: 5 });
  });

  await waitDescribing(
    async () => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'ephemeral-box' && state === 'connected'),
    () => `Ephemeral Box connected; output: ${dialRun.output()}`,
  );
  assert.equal(fs.existsSync(path.join(ephemeralHand.folder, HAND_LINKS_FILENAME)), false, '--ephemeral must never write hand-links.json');

  const newestDevice = pairingsOf(home).listDevices().at(-1) ?? assert.fail('missing paired device');
  assert.equal(pairingsOf(home).revokeDevice(newestDevice.id).ok, true);

  await waitFor(
    async () => !(await listMachines(testContext, home)).some(({ entry }) => entry.id === 'ephemeral-box'),
    'revoked hand removed immediately from home',
    LINK_DEADLINE_MS,
  );
  await waitFor(() => dialRun.process.exitCode !== null, 'ephemeral hand exited after revocation', LINK_DEADLINE_MS);
  assert.equal(dialRun.process.exitCode, 1, `expected exit code 1 on revocation; output: ${dialRun.output()}`);

  const parsedNoLink = parseCommand(OWNED_COMMAND_SPECS.machine, ['dial', 'no-link', remoteUrl(home), '--ephemeral']);
  assert.equal(parsedNoLink.kind, 'run');
  const noLinkRun = startHandDialProcess(ephemeralHand, ['no-link', remoteUrl(home), '--ephemeral']);
  testContext.after(async () => { await noLinkRun.stop(); });
  await waitFor(() => noLinkRun.process.exitCode !== null, 'ephemeral dial without link exited', LINK_DEADLINE_MS);
  assert.equal(noLinkRun.process.exitCode, 1, noLinkRun.output());
  assert.match(noLinkRun.output(), /--ephemeral requires a pairing link/);
});

test('hand acceptor rejects local-port, unauthenticated, protocol-mismatch, cross-device collision, and >8 capacity while replacing same-device reconnects', async (testContext) => {
  const { home } = homeHarness();
  const deviceA = await redeemDeviceCookie(home);
  const deviceB = await redeemDeviceCookie(home);
  const openSockets: WebSocket[] = [];
  testContext.after(() => { for (const openSocket of openSockets) openSocket.terminate(); });

  assert.equal(await waitSocketStatus(openRawHandSocket(home.remotePort)), 401, 'unauthenticated hand upgrade refused');
  assert.equal(await waitSocketStatus(openRawHandSocket(home.localPort, deviceA.cookieHeader)), 401, 'local-port hand upgrade refused');

  const mismatch = await openAndSendHello(home.remotePort, deviceA.cookieHeader, {
    type: 'hello', name: 'old-box', build: '0.1.0', protocol: HAND_LINK_MIN_PROTOCOL - 1,
    info: sampleMachineInfo('old-box', HAND_LINK_MIN_PROTOCOL - 1), localAgents: [],
  });
  openSockets.push(mismatch.socket);
  assert.equal(mismatch.reply.type, 'hello-refused');
  assert.equal(mismatch.reply.reasonCode, 'protocol-mismatch');

  const first = await openAndSendHello(home.remotePort, deviceA.cookieHeader, {
    type: 'hello', name: 'Shared Name', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION,
    info: sampleMachineInfo('Shared Name'), localAgents: [],
  });
  openSockets.push(first.socket);
  assert.equal(first.reply.type, 'hello-ack');

  const collision = await openAndSendHello(home.remotePort, deviceB.cookieHeader, {
    type: 'hello', name: 'Shared Name', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION,
    info: sampleMachineInfo('Shared Name'), localAgents: [],
  });
  openSockets.push(collision.socket);
  assert.equal(collision.reply.type, 'hello-refused');
  assert.equal(collision.reply.status, 409);
  assert.equal(collision.reply.reasonCode, 'name-collision');

  const firstReplaced = nextSocketFrame(first.socket);
  const firstClosed = new Promise<number>((resolve) => first.socket.once('close', (code: number) => resolve(code)));
  const replaced = await openAndSendHello(home.remotePort, deviceA.cookieHeader, {
    type: 'hello', name: 'Shared Name', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION,
    info: sampleMachineInfo('Shared Name'), localAgents: [],
  });
  openSockets.push(replaced.socket);
  assert.equal(replaced.reply.type, 'hello-ack');
  assert.equal((await firstReplaced).type, 'replaced', 'previous hand received typed replaced frame');
  assert.equal(await firstClosed, HAND_LINK_WIRE_PROFILE.replacedCloseCode, 'same-device reconnect closed previous hand with replaced close code');

  for (let slotIndex = 2; slotIndex <= LINKED_MACHINES_MAX; slotIndex += 1) {
    const device = await redeemDeviceCookie(home);
    const slot = await openAndSendHello(home.remotePort, device.cookieHeader, {
      type: 'hello', name: `cap-${slotIndex}`, build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION,
      info: sampleMachineInfo(`cap-${slotIndex}`), localAgents: [],
    });
    openSockets.push(slot.socket);
    assert.equal(slot.reply.type, 'hello-ack');
  }

  const overflowDevice = await redeemDeviceCookie(home);
  const overflow = await openAndSendHello(home.remotePort, overflowDevice.cookieHeader, {
    type: 'hello', name: 'cap-overflow', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION,
    info: sampleMachineInfo('cap-overflow'), localAgents: [],
  });
  openSockets.push(overflow.socket);
  assert.equal(overflow.reply.type, 'hello-refused');
  assert.equal(overflow.reply.status, 429);
  assert.equal(overflow.reply.reasonCode, 'capacity-full');
});

test('hand client refuses non-child routes like Telegram sessionReply and invalid chunked sync payloads', async (testContext) => {
  const mockPort = await reserveFreePort();
  const mockServer = http.createServer((request, response) => {
    if (request.url?.startsWith('/pair/')) {
      response.setHeader('Set-Cookie', 'glimmervoid_device=dev-rogue.secret-value; Path=/; HttpOnly');
      response.writeHead(303, { Location: '/' }).end();
      return;
    }
    if (request.url === MACHINE_INFO_ROUTE) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(sampleMachineInfo('rogue-home')));
      return;
    }
    response.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server: mockServer, path: MACHINE_HAND_ROUTE });
  const repliesById = new Map<string, Extract<HandWireFrame, { type: 'rpc-reply' }>>();
  const peerHolder: { socket: WebSocket | null } = { socket: null };
  wss.on('connection', (socket) => {
    peerHolder.socket = socket;
    socket.on('message', (rawBytes) => {
      const frame = JSON.parse(String(rawBytes)) as HandWireFrame;
      if (frame.type === 'hello') {
        socket.send(JSON.stringify({ type: 'hello-ack', homeId: crypto.randomUUID(), machineId: 'rogue-test', deviceId: 'dev-rogue', protocol: MACHINE_LINK_PROTOCOL_VERSION } satisfies HandWireFrame));
      }
      if (frame.type === 'rpc-reply') repliesById.set(frame.id, frame);
    });
  });
  await listenOnLoopback(mockServer, mockPort);

  let slotReleaseCount = 0;
  const unexpectedReply = async () => ({ status: 500, body: { ok: false as const, error: 'unexpected call' } });
  const handClient = createHandClient({
    name: 'rogue-test',
    homeUrl: `http://127.0.0.1:${mockPort}`,
    pairingLink: `http://127.0.0.1:${mockPort}/pair/tok123`,
    isEphemeral: true,
    configPath: path.join(os.tmpdir(), 'unused-config.json'),
    build: '0.77.1',
    readMachineInfo: async () => sampleMachineInfo('rogue-test'),
    listSummaries: () => ({ sessions: [], isPartial: false, latestAlertSequence: 0 }),
    machineFacts: () => ({ liveSessionCount: 0, nextSessionWakeAt: null }),
    savedConfigSettled: async () => {},
    homeChildren: () => ({
      reserveSyncSlot: () => ({
        ok: true as const,
        reservation: { commit: () => ({ status: 200, body: { ok: true as const } }), release: () => { slotReleaseCount += 1; } },
      }),
      spawn: unexpectedReply,
      send: unexpectedReply,
      answer: unexpectedReply,
      close: unexpectedReply,
    }),
    childNews: { startReplay: () => null },
    localAgents: () => ['claude-code'],
  });
  testContext.after(async () => {
    await handClient.stop();
    for (const client of wss.clients) client.terminate();
    wss.close();
    mockServer.closeAllConnections();
    await closeServer(mockServer);
  });
  assert.equal((await handClient.start()).ok, true);
  await waitFor(() => peerHolder.socket !== null && handClient.phase() === 'connected', 'hand connected to mock home', LINK_DEADLINE_MS);
  const peer = peerHolder.socket ?? assert.fail('missing mock home socket');

  peer.send(JSON.stringify({ type: 'rpc-request', id: 'rpc-telegram', route: `${MACHINE_SESSIONS_ROUTE}/s1${SESSION_REPLY_PATH_SUFFIX}`, body: { text: 'hi', askToken: null } } satisfies HandWireFrame));
  await waitFor(() => repliesById.has('rpc-telegram'), 'telegram route refused', LINK_DEADLINE_MS);
  assert.equal(repliesById.get('rpc-telegram')?.status, 404);

  const validChildId = `agent-spawn-${crypto.randomUUID()}`;
  peer.send(JSON.stringify({ type: 'rpc-request', id: 'rpc-bad-chunk', route: `${MACHINE_CHILDREN_ROUTE}/${validChildId}${MACHINE_CHILD_SYNC_SUFFIX}`, body: {}, hasChunks: true, expectedBytes: 10 } satisfies HandWireFrame));
  peer.send(JSON.stringify({ type: 'rpc-chunk', id: 'rpc-bad-chunk', seq: 2, dataBase64: Buffer.from('abc').toString('base64'), isLast: true } satisfies HandWireFrame));
  await waitFor(() => repliesById.has('rpc-bad-chunk'), 'out-of-order chunk refused', LINK_DEADLINE_MS);
  assert.equal(repliesById.get('rpc-bad-chunk')?.status, 400);
  assert.equal(slotReleaseCount, 1, 'sync slot was released on malformed chunk abort');
});
