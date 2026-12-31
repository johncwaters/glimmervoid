import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';

import { isRowPressable, joinedRosterRows, machinesGroupOf, remoteStartOf } from '../public/machines/machines-core.ts';
import { createBackend } from '../server/backend/backend.ts';
import { HAND_LINKS_FILENAME } from '../server/core/glimmervoid-state-core.ts';
import { createConfigOwnedStore } from '../server/machines/config-owned-store.ts';
import { handCredentialKey } from '../server/machines/core/hand-link-core.ts';
import { createHandClient } from '../server/machines/hand-client.ts';
import { createHandLinks } from '../server/machines/hand-links.ts';
import { createMachineBroadcast } from '../server/machines/machine-broadcast.ts';
import { createMachineRegistry } from '../server/machines/machine-registry.ts';
import { HAND_LINK_MIN_PROTOCOL, MACHINE_HAND_ROUTE, MACHINE_INFO_ROUTE, MACHINE_LINK_PROTOCOL_VERSION, machineForCli } from '../shared/contracts/machines.ts';
import type { HandWireFrame, LinkedMachine, ListedMachine, MachineInfo, SessionSummary } from '../shared/contracts/machines.ts';
import { STATES } from '../shared/states.ts';
import { DEFAULT_TIMER_FNS } from '../shared/timer-deps.ts';
import type { TimerHandle } from '../shared/timer-deps.ts';
import { git } from './helpers/git-fixture.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import type { Backend } from './helpers/lanes.ts';
import { LINK_DEADLINE_MS } from './helpers/machine-frames.ts';
import { createMachine, endTerminalKeeper, environmentRestorer, listMachines, mintPairingLink, pairingsOf, remoteUrl, REPO_ROOT } from './helpers/machine-pair.ts';
import type { Machine } from './helpers/machine-pair.ts';
import { installFakeClaude, QUESTION, readUntil, runningParent, setParentResume, verbsOf, waitDescribing } from './helpers/placed-children.ts';
import { waitFor, waitForFsWatchToArm } from './helpers/wait-for.ts';

const SHARED_ORIGIN = 'git@github.com:example/SharedRestart.git';

interface RestartHarness {
  home: Machine;
  homeBackend: Backend;
  homeServers: Server[];
  remoteSockets: Set<Socket>;
  restoreEnvironment: () => void;
}

function seedOrigin(homeFolder: string, projectDirs: readonly string[]): void {
  const bareDir = path.join(homeFolder, 'origin.git').replaceAll(path.sep, '/');
  const seedDir = path.join(homeFolder, 'seed');
  git(['init', '-q', '--bare', '-b', 'main', bareDir]);
  git(['init', '-q', '-b', 'main', seedDir]);
  fs.writeFileSync(path.join(seedDir, 'README.md'), 'restart seed\n');
  git(['add', '.'], seedDir);
  git(['commit', '-q', '-m', 'seed'], seedDir);
  git(['push', '-q', bareDir, 'main'], seedDir);
  const sshShim = path.join(homeFolder, 'ssh-to-origin.sh');
  fs.writeFileSync(sshShim, `#!/bin/sh\nfor word in "$@"; do last=$word; done\ncase "$last" in\n  git-upload-pack*) exec git-upload-pack '${bareDir}' ;;\nesac\nexit 1\n`, { mode: 0o755 });
  git(['config', '--global', 'core.sshCommand', sshShim.replaceAll(path.sep, '/')]);
  for (const projectDir of projectDirs) {
    git(['remote', 'set-url', 'origin', SHARED_ORIGIN], projectDir);
    git(['fetch', '-q', 'origin'], projectDir);
    git(['checkout', '-q', '-B', 'main', 'origin/main'], projectDir);
    git(['remote', 'set-head', 'origin', 'main'], projectDir);
  }
}

async function bootHome(home: Machine, remoteSockets: Set<Socket>, beforeListen: (backend: Backend) => void = () => {}): Promise<{ homeBackend: Backend; homeServers: Server[] }> {
  const [localServer, remoteServer] = [http.createServer(), http.createServer()];
  const homeBackend = createBackend(localServer, { staticDir: path.join(REPO_ROOT, 'public') });
  beforeListen(homeBackend);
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
  return { homeBackend, homeServers: [localServer, remoteServer] };
}

async function stopHome({ homeBackend, homeServers }: Pick<RestartHarness, 'homeBackend' | 'homeServers'>): Promise<void> {
  await settleBackendShutdown(homeBackend);
  for (const server of homeServers) {
    server.closeAllConnections();
    await closeServer(server);
  }
}

function startHandDial(hand: Machine, args: readonly string[]): { process: ChildProcess; output: () => string; stop: () => Promise<number | null> } {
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
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  const exited = new Promise<number | null>((resolve) => { child.once('exit', (code) => resolve(code)); });
  return {
    process: child,
    output: () => output,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      return exited;
    },
  };
}

function spawnedSessionIdOf(body: unknown): string {
  if (typeof body === 'object' && body !== null && 'sessionId' in body && typeof body.sessionId === 'string') return body.sessionId;
  return assert.fail(`missing sessionId in ${JSON.stringify(body)}`);
}

test('live hand child survives a home restart via reconnect grace, while a hand revoked during downtime is forgotten immediately', async (testContext) => {
  const homeFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hand-restart-home-'));
  const handFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hand-restart-worker-'));
  const home = await createMachine(homeFolder, 'home', ['laptop-notes'], { 'laptop-notes': SHARED_ORIGIN });
  const hand = await createMachine(handFolder, 'worker', ['renderer'], { renderer: SHARED_ORIGIN });
  seedOrigin(homeFolder, [path.join(homeFolder, 'projects', 'laptop-notes'), path.join(handFolder, 'projects', 'renderer')]);
  const agentLogPath = installFakeClaude(hand);
  const agentLog = () => (fs.existsSync(agentLogPath) ? fs.readFileSync(agentLogPath, 'utf8') : '');
  const restoreEnvironment = environmentRestorer('GLIMMERVOID_CONFIG', 'GLIMMERVOID_HOME');
  process.env.GLIMMERVOID_CONFIG = home.configPath;
  process.env.GLIMMERVOID_HOME = home.folder;

  const remoteSockets = new Set<Socket>();
  const harness: RestartHarness = { home, ...await bootHome(home, remoteSockets), remoteSockets, restoreEnvironment };
  const dialRun = startHandDial(hand, ['Restart Hand', remoteUrl(home), mintPairingLink(home)]);
  testContext.after(async () => {
    await dialRun.stop();
    await endTerminalKeeper(hand);
    await stopHome(harness);
    harness.restoreEnvironment();
    fs.rmSync(hand.folder, { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(home.folder, { recursive: true, force: true, maxRetries: 5 });
  });

  await waitDescribing(
    async () => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'restart-hand' && state === 'connected'),
    () => `Restart Hand connected; output: ${dialRun.output()}`,
  );

  const { parent } = runningParent(harness, testContext);
  const postBefore = verbsOf(parent, harness);
  const spawned = await postBefore('spawn', { prompt: 'Survive home restart', name: 'survivor', machine: 'Restart Hand' });
  assert.equal(spawned.status, 200, `${JSON.stringify(spawned.body)} ${dialRun.output()}`);
  const childId = spawnedSessionIdOf(spawned.body);

  const initialNews = await readUntil(postBefore, 'survivor agent', agentLog, (text) => text.includes(QUESTION));
  const askId = new RegExp(`${childId} ([\\w-]{8,})`).exec(initialNews)?.[1] ?? assert.fail(initialNews);
  assert.deepEqual((await postBefore('answer', { child: 'survivor agent', ask: askId, answers: { [QUESTION]: 'sqlite' } })).body, { ok: true });
  await waitDescribing(() => agentLog().includes('answered') && agentLog().includes('sqlite'), () => `initial answer reached hand: ${agentLog()}`);

  await stopHome(harness);
  fs.writeFileSync(path.join(hand.folder, 'bin', 'say.txt'), 'sent while home restarted');
  await waitDescribing(() => agentLog().includes('sent while home restarted'), () => `hand child sent message during home restart: ${agentLog()}`);
  setParentResume(home, randomUUID(), false);
  Object.assign(harness, await bootHome(home, remoteSockets, (homeBackend) => { runningParent({ homeBackend }, testContext); }));

  const resumedParent = harness.homeBackend.getSession('home-laptop-notes') ?? assert.fail('missing resumed parent');
  const postAfter = verbsOf(resumedParent, harness);
  await waitFor(
    async () => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'restart-hand' && state === 'connected'),
    'Restart Hand reconnected after home restart',
    LINK_DEADLINE_MS,
  );
  const afterNews = await readUntil(postAfter, 'survivor agent', agentLog, (text) => text.includes('sent while home restarted'));
  assert.doesNotMatch(afterNews, /was removed from this Glimmervoid/, 'hand child must not be marked lost during reconnect grace');
  assert.deepEqual((await postAfter('send', { words: ['survivor agent', 'still alive'] })).body, { ok: true });
  await waitDescribing(() => agentLog().includes('typed'), () => `post-restart send woke hand child: ${agentLog()}`);
  assert.deepEqual((await postAfter('close', { child: 'survivor agent', discard: true })).body, { ok: true, closed: childId });

  const spawnedSecond = await postAfter('spawn', { prompt: 'Revoke during downtime', name: 'revoked-kid', machine: 'Restart Hand' });
  assert.equal(spawnedSecond.status, 200, JSON.stringify(spawnedSecond.body));
  await waitDescribing(() => (agentLog().match(/"cwd"/g)?.length ?? 0) >= 2, () => `second hand child launched: ${agentLog()}`);

  await stopHome(harness);
  const pairedDevice = pairingsOf(home).listDevices().at(-1) ?? assert.fail('missing hand device');
  assert.equal(pairingsOf(home).revokeDevice(pairedDevice.id).ok, true);
  setParentResume(home, randomUUID(), false);
  Object.assign(harness, await bootHome(home, remoteSockets, (homeBackend) => { runningParent({ homeBackend }, testContext); }));

  const parentAfterRevoke = harness.homeBackend.getSession('home-laptop-notes') ?? assert.fail('missing parent after revoke');
  const postAfterRevoke = verbsOf(parentAfterRevoke, harness);
  const revokedNews = await readUntil(postAfterRevoke, 'revoked-kid agent', agentLog, (text) => text.includes('was removed from this Glimmervoid'));
  assert.match(revokedNews, /can no longer be reached: Restart Hand was removed from this Glimmervoid/);
});

function sampleHandInfo(name: string, protocol = MACHINE_LINK_PROTOCOL_VERSION): MachineInfo {
  return { protocol, minProtocol: HAND_LINK_MIN_PROTOCOL, name, build: '0.78.1+test', liveSessionCount: 0, memoryAvailableMb: 2048, nextSessionWakeAt: null };
}

test('hardening proofs: UTF-8 close cap, forward-compat HandWireFrame, CLI v4 floor, feed protocol floor, and early 429 upload abort', async (testContext) => {
  const port = await reserveFreePort();
  const handLinks = createHandLinks({
    homeId: () => '11111111-1111-4111-8111-111111111111',
    ownBuild: '0.78.1',
    isDeviceTrusted: () => true,
    isConfiguredMachine: (machineId) => machineId === 'gpu-1',
    outboundCount: () => 1,
  });
  const server = http.createServer();
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const deviceId = String(request.headers.cookie ?? '').replace(/^glimmervoid_device=/, '').split('.')[0] || 'dev-a';
    handLinks.acceptHand(request, socket, head, deviceId);
  });
  await listenOnLoopback(server, port);
  testContext.after(async () => { handLinks.stop(); server.closeAllConnections(); await closeServer(server); });

  const openWs = async (deviceId: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, { headers: { cookie: `glimmervoid_device=${deviceId}.sec` } });
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    testContext.after(() => ws.terminate());
    return ws;
  };

  const cjkName = `gpu-1-${'\u6f22'.repeat(34)}`;
  const utf8Ws = await openWs('dev-utf8');
  const utf8Close = new Promise<{ code: number; reason: Buffer }>((resolve) => utf8Ws.once('close', (code: number, reason: Buffer) => resolve({ code, reason })));
  utf8Ws.send(JSON.stringify({ type: 'hello', name: cjkName, build: '0.78.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: sampleHandInfo(cjkName), localAgents: [] }));
  const closedUtf8 = await utf8Close;
  assert.equal(closedUtf8.code, 1008);
  assert.ok(closedUtf8.reason.length <= 123, `RFC 6455 close reason exceeded 123 UTF-8 bytes: ${closedUtf8.reason.length}`);

  const futureWs = await openWs('dev-p29');
  const ackFrame = new Promise<HandWireFrame>((resolve) => futureWs.once('message', (raw) => resolve(JSON.parse(String(raw)) as HandWireFrame)));
  futureWs.send(JSON.stringify({
    type: 'hello', name: 'Future Hand', build: '0.79.0', protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: HAND_LINK_MIN_PROTOCOL,
    info: { ...sampleHandInfo('Future Hand', MACHINE_LINK_PROTOCOL_VERSION + 1), futureInfoField: true },
    localAgents: ['claude-code'], localLoginAgents: ['claude-code'],
  }));
  const ack = await ackFrame;
  assert.equal(ack.type, 'hello-ack');
  assert.equal(ack.protocol, MACHINE_LINK_PROTOCOL_VERSION);

  let chunksAfterRefusal = 0;
  futureWs.on('message', (raw) => {
    const parsed = JSON.parse(String(raw)) as HandWireFrame;
    if (parsed.type === 'rpc-request') {
      futureWs.send(JSON.stringify({ type: 'rpc-reply', id: parsed.id, status: 429, body: { ok: false, error: 'too many concurrent WIP sync uploads' } }));
    }
    if (parsed.type === 'rpc-chunk') chunksAfterRefusal += 1;
  });
  const bigBundle = path.join(os.tmpdir(), `glimmervoid-abort-${randomUUID()}.bin`);
  fs.writeFileSync(bigBundle, Buffer.alloc(2 * 1024 * 1024, 0x42));
  testContext.after(() => fs.rmSync(bigBundle, { force: true }));
  const uploadOutcome = await handLinks.uploadBundle({
    machineId: 'future-hand', childId: `agent-spawn-${randomUUID()}`, filePath: bigBundle, sizeBytes: 2 * 1024 * 1024, timeoutMs: 5000,
    replySchema: z.object({ ok: z.boolean(), error: z.string().optional() }),
  });
  assert.equal(uploadOutcome.kind, 'answered');
  assert.equal(uploadOutcome.status, 429);
  assert.ok(chunksAfterRefusal < 16, `expected early abort after 429 reply, received ${chunksAfterRefusal} chunks`);

  const badFeedClose = new Promise<number>((resolve) => futureWs.once('close', (code: number) => resolve(code)));
  futureWs.send(JSON.stringify({
    type: 'feed',
    frame: { type: 'summary', info: { ...sampleHandInfo('Future Hand', HAND_LINK_MIN_PROTOCOL - 1), minProtocol: 25 }, sessions: [], isPartial: false, latestAlertSequence: 0 },
  }));
  assert.equal(await badFeedClose, 1008, 'feed frame violating HAND_LINK_MIN_PROTOCOL must close socket');

  const handListed: ListedMachine = {
    entry: { id: 'gpu-hand', name: 'GPU Hand', url: null, wakeDeadlineSeconds: null, idleSleepMinutes: null },
    state: 'connected', reason: null, info: null, sessions: [], isPartial: false, problem: null, failedSleep: null,
  };
  assert.equal(machineForCli(handListed, '4').entry.url, null, 'CLI v4 keeps dialed-in hand url=null');
  assert.equal(typeof machineForCli(handListed, '2').entry.url, 'string');
});

test('hardening proofs: not-owner preserves credential, 404 info fails fast, authenticating replaced stops cleanly, and UI/broadcast suppress hand updates', async (testContext) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hand-hardening-'));
  const configPath = path.join(folder, 'config.json');
  const restoreEnv = environmentRestorer('GLIMMERVOID_HOME', 'GLIMMERVOID_CONFIG');
  process.env.GLIMMERVOID_HOME = folder;
  process.env.GLIMMERVOID_CONFIG = configPath;
  testContext.after(() => { restoreEnv(); fs.rmSync(folder, { recursive: true, force: true }); });

  const notOwnerPort = await reserveFreePort();
  const notOwnerServer = http.createServer((request, response) => {
    if (request.url === MACHINE_INFO_ROUTE) {
      response.writeHead(403, { 'content-type': 'application/json', 'x-glimmervoid-refusal': 'not-owner' }).end(JSON.stringify({ error: 'not-owner' }));
      return;
    }
    response.writeHead(404).end();
  });
  notOwnerServer.on('upgrade', (_request, socket) => { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); });
  await listenOnLoopback(notOwnerServer, notOwnerPort);
  testContext.after(async () => { notOwnerServer.closeAllConnections(); await closeServer(notOwnerServer); });

  const origin = `http://127.0.0.1:${notOwnerPort}`;
  const credStore = createConfigOwnedStore({ configPath, stateName: HAND_LINKS_FILENAME, recordSchema: z.strictObject({ deviceCookie: z.string().min(1), deviceId: z.string().optional() }) });
  const key = handCredentialKey(origin, 'Owner Box');
  credStore.save(key, { deviceCookie: 'dev-owner.secret', deviceId: 'dev-owner' });
  const clientDeps = {
    configPath, build: '0.78.1', readMachineInfo: async () => sampleHandInfo('Owner Box'),
    listSummaries: () => ({ sessions: [], isPartial: false, latestAlertSequence: 0 }),
    machineFacts: () => ({ liveSessionCount: 0, nextSessionWakeAt: null }),
    savedConfigSettled: async () => {}, homeChildren: () => null, childNews: { startReplay: () => null }, localAgents: () => ['claude-code'],
  };
  const ownerClient = createHandClient({ ...clientDeps, name: 'Owner Box', homeUrl: origin });
  assert.equal((await ownerClient.start()).ok, true);
  assert.equal((await ownerClient.done).exitCode, 1);
  assert.notEqual(credStore.recordOf(await credStore.read() ?? {}, key), null, 'not-owner 401 upgrade must preserve saved hand-links.json credential');

  const preLinkPort = await reserveFreePort();
  let preLinkUpgrades = 0;
  const preLinkServer = http.createServer((request, response) => {
    if (request.url?.startsWith('/pair/')) {
      response.setHeader('Set-Cookie', 'glimmervoid_device=old.sec; Path=/; HttpOnly');
      response.writeHead(303, { Location: '/' }).end();
      return;
    }
    response.writeHead(404).end();
  });
  preLinkServer.on('upgrade', (_request, socket) => { preLinkUpgrades += 1; socket.destroy(); });
  await listenOnLoopback(preLinkServer, preLinkPort);
  testContext.after(async () => { preLinkServer.closeAllConnections(); await closeServer(preLinkServer); });
  const preLinkClient = createHandClient({
    ...clientDeps, name: 'PreLink Hand', homeUrl: `http://127.0.0.1:${preLinkPort}`, pairingLink: `http://127.0.0.1:${preLinkPort}/pair/tok-old`,
  });
  assert.equal((await preLinkClient.start()).ok, false, '404 /machine-link/info must refuse before saving or dialing');
  assert.equal(preLinkUpgrades, 0);

  const replPort = await reserveFreePort();
  let replConnections = 0;
  const replServer = http.createServer((request, response) => {
    if (request.url === MACHINE_INFO_ROUTE) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(sampleHandInfo('repl-home')));
      return;
    }
    response.writeHead(404).end();
  });
  const replWss = new WebSocketServer({ server: replServer, path: MACHINE_HAND_ROUTE });
  const peerClosed = new Promise<void>((resolve) => {
    replWss.on('connection', (socket) => {
      replConnections += 1;
      socket.once('close', () => resolve());
      socket.once('message', () => {
        socket.send(JSON.stringify({ type: 'replaced', reason: 'replaced by newer connection from same device' }));
      });
    });
  });
  await listenOnLoopback(replServer, replPort);
  testContext.after(async () => { for (const client of replWss.clients) client.terminate(); replWss.close(); replServer.closeAllConnections(); await closeServer(replServer); });
  const replOrigin = `http://127.0.0.1:${replPort}`;
  credStore.save(handCredentialKey(replOrigin, 'Repl Box'), { deviceCookie: 'dev-repl.sec', deviceId: 'dev-repl' });
  const reconnectDelays: number[] = [];
  const replClient = createHandClient({
    ...clientDeps, name: 'Repl Box', homeUrl: replOrigin,
    setTimeoutFn: (callback, delayMs): TimerHandle => {
      if (delayMs < 5000) reconnectDelays.push(delayMs);
      return DEFAULT_TIMER_FNS.setTimeoutFn(callback, delayMs);
    },
  });
  assert.equal((await replClient.start()).ok, true);
  assert.equal((await replClient.done).exitCode, 0);
  await peerClosed;
  assert.equal(replClient.phase(), 'closed');
  assert.equal(replConnections, 1);
  assert.deepEqual(reconnectDelays, [], 'authenticating replaced frame must never schedule reconnects');

  const regDir = path.join(folder, 'reg-broadcast');
  fs.mkdirSync(regDir, { recursive: true });
  const regMachine = await createMachine(regDir, 'reg-broadcast', []);
  const reg = createMachineRegistry({
    configStore: { config: { projects: [], machines: [] }, configPath: regMachine.configPath, saveAsync: async () => null, lastSaveFailureReason: () => null },
    ownBuild: '0.78.1', hasOpenView: () => false, isDeviceTrusted: () => true,
  });
  testContext.after(() => reg.stop());
  const broadcast = createMachineBroadcast({
    registry: {
      events: reg.events,
      list: () => [{
        entry: { id: 'gpu-hand', name: 'GPU Hand', url: null, wakeCommand: null, sleepCommand: null, wakeDeadlineSeconds: null, idleSleepMinutes: null },
        state: 'connected', reason: null, info: sampleHandInfo('GPU Hand', MACHINE_LINK_PROTOCOL_VERSION), sessions: [], isPartial: false, problem: null, failedSleep: null,
      }],
    },
    readHomeRepositories: async () => [], broadcast: () => {},
    alerts: { noteFrame: () => {}, raiseWaiting: () => false, recheckHeldAlerts: () => {}, forgetMachine: () => {}, hasActiveAgents: () => false },
  });
  testContext.after(() => broadcast.stop());
  const handLinked: LinkedMachine = {
    ...(broadcast.snapshotMessage()?.machines[0]?.machine ?? assert.fail('missing broadcast machine')),
    updateNotice: { direction: 'update-that-machine', state: 'idle', detail: null },
  };
  assert.equal(broadcast.snapshotMessage()?.machines[0]?.machine.updateNotice, undefined);
  assert.equal(machinesGroupOf([{ machine: handLinked, sessions: [] }], new Set())?.lines[0]?.canUpdate, false);
  const handSession: SessionSummary = {
    id: 'agent-spawn-11111111-1111-4111-8111-111111111111', name: 'kid', state: STATES.RUNNING, agent: 'claude-code',
    projectKey: 'repo-1', projectName: 'repo', repositoryKey: 'example/only-hand', parentSessionId: null,
    needsOperator: false, alert: null, heldAskId: null, hasActiveAgents: false, lastWorkedAt: null, unseenOutcome: null,
  };
  const rows = joinedRosterRows([], [{ machine: handLinked, sessions: [handSession] }]);
  assert.equal(rows.length, 1);
  assert.equal(isRowPressable(rows[0].mark), false);
  assert.equal(remoteStartOf(rows), null);
});
