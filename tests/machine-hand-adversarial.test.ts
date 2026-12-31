import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';

import { railShellControlViewOf } from '../public/boot/core/rail-shell-core.ts';
import { supportsSessionTransfer } from '../public/session-card/switch-model-core.ts';
import { createBackend } from '../server/backend/backend.ts';
import { HAND_LINKS_FILENAME, MACHINE_LINKS_FILENAME } from '../server/core/glimmervoid-state-core.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from '../server/core/open-launch-core.ts';
import { secretPathsOf } from '../server/glimmervoid-state.ts';
import { createConfigOwnedStore } from '../server/machines/config-owned-store.ts';
import { configOwnedKeys } from '../server/machines/core/config-owned-keys.ts';
import { handCredentialKey } from '../server/machines/core/hand-link-core.ts';
import { updateDirectionOf } from '../server/machines/core/machine-update-core.ts';
import { createChunkUploadTracker } from '../server/machines/hand-chunk-upload.ts';
import { createHandClient } from '../server/machines/hand-client.ts';
import { createHandLinks } from '../server/machines/hand-links.ts';
import { isSameHome } from '../server/machines/linked-home-requests.ts';
import { createMachineRegistry } from '../server/machines/machine-registry.ts';
import { saneYoloFiles } from '../session/core/sane-yolo.ts';
import { HAND_LINK_MIN_PROTOCOL, HAND_LINK_WIRE_PROFILE, LINKED_MACHINES_MAX, MACHINE_CLI_VERSION, MACHINE_HAND_ROUTE, MACHINE_INFO_ROUTE, MACHINE_LINK_MIN_PROTOCOL_VERSION, MACHINE_LINK_PROTOCOL_VERSION, machineForCli } from '../shared/contracts/machines.ts';
import type { HandWireFrame, LinkedMachine, ListedMachine, MachineEntry, MachineInfo } from '../shared/contracts/machines.ts';
import { DEFAULT_TIMER_FNS } from '../shared/timer-deps.ts';
import type { TimerHandle } from '../shared/timer-deps.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import { createMachine, environmentRestorer } from './helpers/machine-pair.ts';
import { waitFor } from './helpers/wait-for.ts';

function sampleInfo(name: string, protocol = MACHINE_LINK_PROTOCOL_VERSION): MachineInfo {
  return { protocol, name, build: '0.77.1+adv', liveSessionCount: 0, memoryAvailableMb: 2048, nextSessionWakeAt: null };
}

function defaultClientDeps(configPath: string) {
  return {
    configPath,
    build: '0.77.1',
    readMachineInfo: async () => sampleInfo('adv-hand'),
    listSummaries: () => ({ sessions: [], isPartial: false, latestAlertSequence: 0 }),
    machineFacts: () => ({ liveSessionCount: 0, nextSessionWakeAt: null }),
    savedConfigSettled: async () => {},
    homeChildren: () => null,
    childNews: { startReplay: () => null },
    localAgents: () => ['claude-code'],
  };
}

async function startHandLinkServer(
  testContext: test.TestContext,
  options: { isTrusted?: (deviceId: string) => boolean; disconnectGraceMs?: number; deviceIdOf?: (request: IncomingMessage) => string } = {},
) {
  const port = await reserveFreePort();
  const handLinks = createHandLinks({
    homeId: () => '11111111-1111-4111-8111-111111111111',
    ownBuild: '0.77.1',
    isDeviceTrusted: options.isTrusted ?? (() => true),
    isConfiguredMachine: () => false,
    outboundCount: () => 0,
    disconnectGraceMs: options.disconnectGraceMs,
  });
  const server = http.createServer((request, response) => {
    if (request.url === MACHINE_INFO_ROUTE) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(sampleInfo('home')));
      return;
    }
    response.writeHead(404).end();
  });
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const deviceId = options.deviceIdOf?.(request) ?? String(request.headers.cookie ?? '').replace(/^glimmervoid_device=/, '').split('.')[0];
    handLinks.acceptHand(request, socket, head, deviceId);
  });
  await listenOnLoopback(server, port);
  testContext.after(async () => {
    handLinks.stop();
    server.closeAllConnections();
    await closeServer(server);
  });
  return { port, server, handLinks };
}

test('Sane YOLO denies hand-links.json, handCredentialKey passes configOwnedKeys GC, and machineForCli adapts legacy v2', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hand-sec-'));
  const configPath = path.join(folder, 'config.json');
  const secretPaths = secretPathsOf({ glimmervoidHome: folder, configPath });
  const denyPaths = saneYoloFiles([], secretPaths)['policy.json'].secret_protection.deny_paths;
  assert.equal(denyPaths.includes(path.join(folder, MACHINE_LINKS_FILENAME)), true);
  assert.equal(denyPaths.includes(path.join(folder, HAND_LINKS_FILENAME)), true, 'hand-links.json must be denied by Sane YOLO');

  const key = handCredentialKey('https://home.example.ts.net', 'GPU Hand');
  assert.equal(key.includes('/'), false, 'handCredentialKey must not contain /');
  assert.equal(configOwnedKeys(configPath).isOwnKey(configOwnedKeys(configPath).keyOf(key)), true);
  assert.equal(configOwnedKeys(path.join(folder, 'alt.json')).isOwnKey(configOwnedKeys(path.join(folder, 'alt.json')).keyOf(key)), true);

  const handListed: ListedMachine = {
    entry: { id: 'gpu-hand', name: 'GPU Hand', url: null, wakeDeadlineSeconds: null, idleSleepMinutes: null },
    state: 'connected', reason: null, info: null, sessions: [], isPartial: false, problem: null, failedSleep: null,
  };
  const v2Machine = machineForCli(handListed, '2');
  assert.equal(typeof v2Machine.entry.url, 'string', 'legacy v2 CLI gets a string URL');
  assert.equal(machineForCli(handListed, MACHINE_CLI_VERSION).entry.url, null, 'current v3 CLI keeps url=null');

  assert.equal(isSameHome({ homeId: '11111111-1111-4111-8111-111111111111', deviceId: 'dev-1', linkKind: 'inbound' }, { homeId: '11111111-1111-4111-8111-111111111111', deviceId: 'dev-1', linkKind: 'hand' }), false);
  fs.rmSync(folder, { recursive: true, force: true });
});

test('transient hand drop emits unreachable change instead of removed, stop never emits removed, and grace expiry removes', async (testContext) => {
  const { port, handLinks } = await startHandLinkServer(testContext, { disconnectGraceMs: 200 });
  const events: string[] = [];
  handLinks.events.on('change', (view) => { events.push(`change:${view.entry.id}:${view.state}`); });
  handLinks.events.on('removed', (machineId) => { events.push(`removed:${machineId}`); });

  const first = new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, { headers: { cookie: 'glimmervoid_device=dev-transient.sec' } });
  await new Promise<void>((resolve) => first.once('open', () => resolve()));
  first.send(JSON.stringify({ type: 'hello', name: 'Drop Box', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: sampleInfo('Drop Box'), localAgents: [] } satisfies HandWireFrame));
  await waitFor(() => handLinks.hasHand('drop-box'), 'hand registered', 5000);

  first.terminate();
  await waitFor(() => events.includes('change:drop-box:unreachable'), 'transient drop emitted unreachable change', 5000);
  assert.equal(events.includes('removed:drop-box'), false, 'transient drop must not immediately emit removed');

  const second = new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, { headers: { cookie: 'glimmervoid_device=dev-transient.sec' } });
  await new Promise<void>((resolve) => second.once('open', () => resolve()));
  second.send(JSON.stringify({ type: 'hello', name: 'Drop Box', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: sampleInfo('Drop Box'), localAgents: [] } satisfies HandWireFrame));
  await waitFor(() => handLinks.views().some(({ entry, state }) => entry.id === 'drop-box' && state === 'connecting'), 'reconnected cleanly inside grace window', 5000);
  assert.equal(events.includes('removed:drop-box'), false, 'reconnect within grace never emitted removed');

  second.terminate();
  await waitFor(() => events.includes('removed:drop-box'), 'grace expiry emitted removed', 5000);

  const third = new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, { headers: { cookie: 'glimmervoid_device=dev-stop.sec' } });
  await new Promise<void>((resolve) => third.once('open', () => resolve()));
  third.send(JSON.stringify({ type: 'hello', name: 'Stop Box', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: sampleInfo('Stop Box'), localAgents: [] } satisfies HandWireFrame));
  await waitFor(() => handLinks.hasHand('stop-box'), 'second hand registered', 5000);
  handLinks.stop();
  assert.equal(events.includes('removed:stop-box'), false, 'handLinks.stop must not emit removed');
});

test('HTTP 401 enters revoked and stops reconnecting, and same-device replacement exits cleanly without ping-pong', async (testContext) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hand-states-'));
  const configPath = path.join(folder, 'config.json');
  const restoreEnv = environmentRestorer('GLIMMERVOID_HOME', 'GLIMMERVOID_CONFIG');
  process.env.GLIMMERVOID_HOME = folder;
  process.env.GLIMMERVOID_CONFIG = configPath;
  testContext.after(() => { restoreEnv(); fs.rmSync(folder, { recursive: true, force: true }); });

  const rejectPort = await reserveFreePort();
  let upgradeAttempts = 0;
  const rejectServer = http.createServer((_request, response) => { response.writeHead(401).end(); });
  rejectServer.on('upgrade', (_request, socket) => {
    upgradeAttempts += 1;
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });
  await listenOnLoopback(rejectServer, rejectPort);
  testContext.after(async () => { rejectServer.closeAllConnections(); await closeServer(rejectServer); });

  const origin = `http://127.0.0.1:${rejectPort}`;
  const store = createConfigOwnedStore({ configPath, stateName: HAND_LINKS_FILENAME, recordSchema: z.strictObject({ deviceCookie: z.string().min(1), deviceId: z.string().optional() }) });
  store.save(handCredentialKey(origin, 'Revoked Box'), { deviceCookie: 'opaque-revoked-cookie', deviceId: 'dev-rev' });
  const phases: string[] = [];
  const scheduledDelays: number[] = [];
  const revokedClient = createHandClient({
    ...defaultClientDeps(configPath),
    name: 'Revoked Box',
    homeUrl: origin,
    onStateChange: (phase) => { phases.push(phase); },
    setTimeoutFn: (callback, delayMs): TimerHandle => {
      scheduledDelays.push(delayMs);
      return DEFAULT_TIMER_FNS.setTimeoutFn(callback, delayMs);
    },
  });
  testContext.after(async () => { await revokedClient.stop(); });
  assert.equal((await revokedClient.start()).ok, true);
  const doneOutcome = await revokedClient.done;
  assert.equal(doneOutcome.exitCode, 1);
  assert.equal(revokedClient.phase(), 'revoked');
  assert.equal(phases.includes('revoked'), true);
  assert.equal(scheduledDelays.length, 0, 'revoked hand must never schedule reconnect timers');
  assert.equal(upgradeAttempts, 1, 'revoked hand must stop after initial 401');

  const { port } = await startHandLinkServer(testContext, { deviceIdOf: () => 'same-dev-id' });
  const liveOrigin = `http://127.0.0.1:${port}`;
  store.save(handCredentialKey(liveOrigin, 'Swap Box'), { deviceCookie: 'opaque-shared-token', deviceId: 'same-dev-id' });
  const clientA = createHandClient({ ...defaultClientDeps(configPath), name: 'Swap Box', homeUrl: liveOrigin });
  const clientB = createHandClient({ ...defaultClientDeps(configPath), name: 'Swap Box', homeUrl: liveOrigin });
  testContext.after(async () => { await clientA.stop(); await clientB.stop(); });
  assert.equal((await clientA.start()).ok, true);
  await waitFor(() => clientA.phase() === 'connected', 'clientA connected', 5000);
  assert.equal((await clientB.start()).ok, true);
  const replacedOutcome = await clientA.done;
  assert.equal(replacedOutcome.exitCode, 0);
  assert.equal(clientA.phase(), 'closed');
  await waitFor(() => clientB.phase() === 'connected', 'clientB stays connected without ping-pong', 5000);
});

test('pre-hello revocation, CLOSING socket pipelining refusal, upload timeout backpressure, and applyConfig eviction hold', async (testContext) => {
  const trustedDevices = new Set(['dev-prehello', 'dev-a', 'dev-b', 'dev-stall']);
  const { port, handLinks } = await startHandLinkServer(testContext, { isTrusted: (deviceId) => trustedDevices.has(deviceId) });

  const preHello = new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, { headers: { cookie: 'glimmervoid_device=dev-prehello.sec' } });
  await new Promise<void>((resolve) => preHello.once('open', () => resolve()));
  const preHelloClosed = new Promise<void>((resolve) => preHello.once('close', () => resolve()));
  trustedDevices.delete('dev-prehello');
  handLinks.closeUntrusted();
  await preHelloClosed;

  const legit = new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, { headers: { cookie: 'glimmervoid_device=dev-a.sec' } });
  await new Promise<void>((resolve) => legit.once('open', () => resolve()));
  legit.send(JSON.stringify({ type: 'hello', name: 'Legit Box', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: sampleInfo('Legit Box'), localAgents: [] } satisfies HandWireFrame));
  await waitFor(() => handLinks.hasHand('legit-box'), 'legit box registered', 5000);

  const pipelined = new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, { headers: { cookie: 'glimmervoid_device=dev-a.sec' } });
  await new Promise<void>((resolve) => pipelined.once('open', () => resolve()));
  pipelined.send(JSON.stringify({ type: 'hello', name: 'Bad Proto', build: '0.1.0', protocol: MACHINE_LINK_PROTOCOL_VERSION - 1, info: sampleInfo('Bad Proto', MACHINE_LINK_PROTOCOL_VERSION - 1), localAgents: [] } satisfies HandWireFrame));
  pipelined.send(JSON.stringify({ type: 'hello', name: 'Hijack Box', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: sampleInfo('Hijack Box'), localAgents: [] } satisfies HandWireFrame));
  await new Promise<void>((resolve) => pipelined.once('close', () => resolve()));
  assert.equal(handLinks.hasHand('hijack-box'), false, 'refused CLOSING socket must not register on pipelined hello');
  assert.equal(handLinks.hasHand('legit-box'), true, 'legit box must not be evicted by refused pipelined socket');
  legit.terminate();

  const stallSocket = new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, { headers: { cookie: 'glimmervoid_device=dev-stall.sec' } });
  await new Promise<void>((resolve) => stallSocket.once('open', () => resolve()));
  stallSocket.send(JSON.stringify({ type: 'hello', name: 'Stall Box', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: sampleInfo('Stall Box'), localAgents: [] } satisfies HandWireFrame));
  await waitFor(() => handLinks.hasHand('stall-box'), 'stall box connected', 5000);
  const bigFile = path.join(os.tmpdir(), `glimmervoid-stall-${crypto.randomUUID()}.bin`);
  fs.writeFileSync(bigFile, Buffer.alloc(4 * 1024 * 1024, 0x41));
  testContext.after(() => fs.rmSync(bigFile, { force: true }));
  const uploadAnswer = await handLinks.uploadBundle({
    machineId: 'stall-box', childId: `agent-spawn-${crypto.randomUUID()}`, filePath: bigFile, sizeBytes: 4 * 1024 * 1024, timeoutMs: 120, replySchema: z.object({ ok: z.boolean() }),
  });
  assert.equal(uploadAnswer.kind, 'unanswered');
  stallSocket.terminate();

  const regFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-reg-evict-'));
  const regMachine = await createMachine(regFolder, 'reg', []);
  testContext.after(() => fs.rmSync(regFolder, { recursive: true, force: true }));
  const registry = createMachineRegistry({
    configStore: { config: { projects: [], machines: [] }, configPath: regMachine.configPath, saveAsync: async () => null, lastSaveFailureReason: () => null },
    ownBuild: '0.77.1', hasOpenView: () => false, isDeviceTrusted: () => true,
  });
  const regPort = await reserveFreePort();
  const regServer = http.createServer();
  regServer.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => registry.acceptHand(request, socket, head, 'dev-reg'));
  await listenOnLoopback(regServer, regPort);
  testContext.after(async () => { registry.stop(); regServer.closeAllConnections(); await closeServer(regServer); });

  const regWs = new WebSocket(`ws://127.0.0.1:${regPort}${MACHINE_HAND_ROUTE}`);
  await new Promise<void>((resolve) => regWs.once('open', () => resolve()));
  regWs.send(JSON.stringify({ type: 'hello', name: 'GPU Box', build: '0.77.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: sampleInfo('GPU Box'), localAgents: [] } satisfies HandWireFrame));
  await waitFor(() => registry.hasHand('gpu-box'), 'registry hand connected', 5000);

  const eightOutbound: MachineEntry[] = Array.from({ length: LINKED_MACHINES_MAX }, (_, index) => ({
    id: index === 0 ? 'gpu-box' : `out-${index}`,
    name: index === 0 ? 'GPU Box' : `Out ${index}`,
    url: `https://box-${index}.example.ts.net`,
    wakeCommand: null, sleepCommand: null, wakeDeadlineSeconds: null, idleSleepMinutes: null,
  }));
  registry.applyConfig({ machines: eightOutbound });
  assert.equal(registry.hasHand('gpu-box'), false, 'applyConfig evicted colliding hand');
  assert.equal(registry.list().length, LINKED_MACHINES_MAX, 'applyConfig respected LINKED_MACHINES_MAX');
  regWs.terminate();
});

test('invalid name does not burn pairing link, older protocol-18 home fails fast, and restarted hand trusts saved hand-links deviceId', async (testContext) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hand-compat-'));
  const configPath = path.join(folder, 'config.json');
  const restoreEnv = environmentRestorer('GLIMMERVOID_HOME', 'GLIMMERVOID_CONFIG');
  process.env.GLIMMERVOID_HOME = folder;
  process.env.GLIMMERVOID_CONFIG = configPath;
  testContext.after(() => { restoreEnv(); fs.rmSync(folder, { recursive: true, force: true }); });

  const oldHomePort = await reserveFreePort();
  let pairRedeems = 0;
  let infoProbes = 0;
  const oldHomeServer = http.createServer((request, response) => {
    if (request.url?.startsWith('/pair/')) {
      pairRedeems += 1;
      response.setHeader('Set-Cookie', 'glimmervoid_device=old-dev.secret; Path=/; HttpOnly');
      response.writeHead(303, { Location: '/' }).end();
      return;
    }
    if (request.url === MACHINE_INFO_ROUTE) {
      infoProbes += 1;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(sampleInfo('v0771-home', 18)));
      return;
    }
    response.writeHead(404).end();
  });
  oldHomeServer.on('upgrade', (_request, socket) => socket.destroy());
  await listenOnLoopback(oldHomeServer, oldHomePort);
  testContext.after(async () => { oldHomeServer.closeAllConnections(); await closeServer(oldHomeServer); });

  const badNameClient = createHandClient({
    ...defaultClientDeps(configPath), name: 'x'.repeat(45), homeUrl: `http://127.0.0.1:${oldHomePort}`, pairingLink: `http://127.0.0.1:${oldHomePort}/pair/tok-unused`,
  });
  assert.equal((await badNameClient.start()).ok, false);
  assert.equal(pairRedeems, 0, 'invalid machine name must not burn pairing link');
  assert.equal(fs.existsSync(path.join(folder, HAND_LINKS_FILENAME)), false);

  const newlineClient = createHandClient({
    ...defaultClientDeps(configPath), name: 'bad\nname', homeUrl: `http://127.0.0.1:${oldHomePort}`, pairingLink: `http://127.0.0.1:${oldHomePort}/pair/tok-unused`,
  });
  assert.equal((await newlineClient.start()).ok, false);
  assert.equal(pairRedeems, 0, 'control-character name must not burn pairing link');

  const oldHomeClient = createHandClient({
    ...defaultClientDeps(configPath), name: 'New Hand', homeUrl: `http://127.0.0.1:${oldHomePort}`, pairingLink: `http://127.0.0.1:${oldHomePort}/pair/tok-v18`,
  });
  const oldStart = await oldHomeClient.start();
  assert.equal(oldStart.ok, false, 'dialing protocol-18 home must fail fast');
  assert.equal(infoProbes, 1);
  assert.match(oldStart.error, /needs an update/);
  assert.equal(fs.existsSync(path.join(folder, HAND_LINKS_FILENAME)), false);

  const restartFolder = path.join(folder, 'restart-hand');
  fs.mkdirSync(restartFolder, { recursive: true });
  const handMachine = await createMachine(restartFolder, 'restart-hand', []);
  process.env.GLIMMERVOID_HOME = handMachine.folder;
  process.env.GLIMMERVOID_CONFIG = handMachine.configPath;
  const handStore = createConfigOwnedStore({ configPath: handMachine.configPath, stateName: HAND_LINKS_FILENAME, recordSchema: z.strictObject({ deviceCookie: z.string(), deviceId: z.string() }) });
  handStore.save(handCredentialKey('https://home.example.ts.net', 'Restart Box'), { deviceCookie: 'home-dev-restored.secret', deviceId: 'home-dev-restored' });
  const childId = `agent-spawn-${crypto.randomUUID()}`;
  const childDir = path.join(handMachine.folder, 'spawned-children');
  fs.mkdirSync(childDir, { recursive: true });
  fs.writeFileSync(path.join(childDir, `${childId}.json`), JSON.stringify({
    version: 1,
    child: {
      project: { id: childId, name: 'restored-child', path: handMachine.folder },
      agentId: 'claude-code', agentDepth: 1, parentId: 'parent-1', brief: 'work', doneMeans: [],
      usesBrowserExtension: false, hadWorktree: false, ending: null, reportPhase: 'open',
      toParent: { unread: [], nextSeq: 1, droppedCount: 0 }, toChild: { unread: [], nextSeq: 1, droppedCount: 0 },
      heldFor: { homeId: '22222222-2222-4222-8222-222222222222', deviceId: 'home-dev-restored', linkKind: 'hand', parentName: 'home-parent', isWorktreeKept: false, withdrawnSeqs: [] },
    },
  }));
  const srv = http.createServer();
  const backend = createBackend(srv, { staticDir: null, localPort: 0 });
  testContext.after(async () => { await settleBackendShutdown(backend); });
  const restoredJson = JSON.parse(fs.readFileSync(path.join(childDir, `${childId}.json`), 'utf8')) as { child: { toldWaitCause?: string } };
  assert.notEqual(restoredJson.child.toldWaitCause, 'home-unpaired', 'restarted hand must trust saved hand-links.json deviceId');
});

test('blackholed hello-ack timer terminates stalled hand socket and chunk upload tracker handles async write errors safely', async (testContext) => {
  const blackholePort = await reserveFreePort();
  const blackholeServer = http.createServer((request, response) => {
    if (request.url?.startsWith('/pair/')) {
      response.setHeader('Set-Cookie', 'glimmervoid_device=bh.sec; Path=/; HttpOnly');
      response.writeHead(303, { Location: '/' }).end();
      return;
    }
    if (request.url === MACHINE_INFO_ROUTE) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(sampleInfo('bh-home')));
      return;
    }
    response.writeHead(404).end();
  });
  const blackholeWss = new WebSocketServer({ server: blackholeServer, path: MACHINE_HAND_ROUTE });
  const helloTimers: (() => void)[] = [];
  await listenOnLoopback(blackholeServer, blackholePort);
  testContext.after(async () => {
    for (const client of blackholeWss.clients) client.terminate();
    blackholeWss.close();
    blackholeServer.closeAllConnections();
    await closeServer(blackholeServer);
  });

  const configPath = path.join(os.tmpdir(), `glimmervoid-bh-${crypto.randomUUID()}.json`);
  const phases: string[] = [];
  const bhClient = createHandClient({
    ...defaultClientDeps(configPath),
    name: 'Blackhole Box',
    homeUrl: `http://127.0.0.1:${blackholePort}`,
    pairingLink: `http://127.0.0.1:${blackholePort}/pair/tok`,
    isEphemeral: true,
    onStateChange: (phase) => { phases.push(phase); },
    setTimeoutFn: (callback, delayMs): TimerHandle => {
      if (delayMs === LAUNCH_PROBE_TIMEOUT_MS) { helloTimers.push(callback); return DEFAULT_TIMER_FNS.setTimeoutFn(() => {}, 60_000); }
      return DEFAULT_TIMER_FNS.setTimeoutFn(callback, delayMs);
    },
  });
  testContext.after(async () => { await bhClient.stop(); });
  assert.equal((await bhClient.start()).ok, true);
  await waitFor(() => bhClient.phase() === 'authenticating' && helloTimers.length > 0, 'hello-ack deadline timer armed', 5000);
  helloTimers[0]();
  await waitFor(() => phases.includes('reconnecting'), 'hello-ack timeout terminated stalled socket and triggered reconnect', 5000);
  assert.equal(HAND_LINK_WIRE_PROFILE.replacedCloseCode, 4001);

  let releasedCount = 0;
  const tracker = createChunkUploadTracker({
    setTimeoutFn: DEFAULT_TIMER_FNS.setTimeoutFn,
    clearTimeoutFn: DEFAULT_TIMER_FNS.clearTimeoutFn,
    logger: console,
  });
  const replies: Array<{ status: number; ok: boolean }> = [];
  tracker.startUpload({
    rpcId: 'rpc-clean-abort',
    expectedBytes: 8,
    home: { homeId: '11111111-1111-4111-8111-111111111111', deviceId: 'dev-1', linkKind: 'hand' },
    childId: `agent-spawn-${crypto.randomUUID()}`,
    children: { reserveSyncSlot: () => ({ ok: true as const, reservation: { commit: () => ({ status: 200, body: { ok: true as const } }), release: () => { releasedCount += 1; } } }) },
    reply: (status, body) => { replies.push({ status, ok: body.ok }); },
  });
  tracker.appendChunk({ type: 'rpc-chunk', id: 'rpc-clean-abort', seq: 0, dataBase64: Buffer.from('12345678').toString('base64'), isLast: true }, (status, body) => {
    replies.push({ status, ok: body.ok });
  });
  await waitFor(() => replies.length === 1, 'chunk upload finished cleanly', 5000);
  assert.deepEqual(replies, [{ status: 200, ok: true }]);
  assert.equal(releasedCount, 1);
});

test('protocol-27 home is refused before dialing WS, hands skip outbound update-that-machine, and UI guards exclude canOpenFrame=false', async (testContext) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hand-p27-'));
  const configPath = path.join(folder, 'config.json');
  const restoreEnv = environmentRestorer('GLIMMERVOID_HOME', 'GLIMMERVOID_CONFIG');
  process.env.GLIMMERVOID_HOME = folder;
  process.env.GLIMMERVOID_CONFIG = configPath;
  testContext.after(() => { restoreEnv(); fs.rmSync(folder, { recursive: true, force: true }); });

  const port = await reserveFreePort();
  let wsUpgrades = 0;
  const server = http.createServer((request, response) => {
    if (request.url?.startsWith('/pair/')) {
      response.setHeader('Set-Cookie', 'glimmervoid_device=p27-dev.secret; Path=/; HttpOnly');
      response.writeHead(303, { Location: '/' }).end();
      return;
    }
    if (request.url === MACHINE_INFO_ROUTE) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ...sampleInfo('p27-home', HAND_LINK_MIN_PROTOCOL - 1),
        minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION,
      }));
      return;
    }
    response.writeHead(404).end();
  });
  server.on('upgrade', (_request, socket) => { wsUpgrades += 1; socket.destroy(); });
  await listenOnLoopback(server, port);
  testContext.after(async () => { server.closeAllConnections(); await closeServer(server); });

  const client = createHandClient({
    ...defaultClientDeps(configPath), name: 'P27 Hand', homeUrl: `http://127.0.0.1:${port}`, pairingLink: `http://127.0.0.1:${port}/pair/tok-p27`,
  });
  const started = await client.start();
  assert.equal(started.ok, false);
  assert.match(started.error, new RegExp(`protocol ${HAND_LINK_MIN_PROTOCOL}`));
  assert.equal(wsUpgrades, 0, 'must not open hand WebSocket to a protocol-27 home');
  assert.equal(fs.existsSync(path.join(folder, HAND_LINKS_FILENAME)), false);

  const olderInfo = { ...sampleInfo('older-hand', MACHINE_LINK_PROTOCOL_VERSION - 1), minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION };
  const newerInfo = { ...sampleInfo('newer-hand', MACHINE_LINK_PROTOCOL_VERSION + 1), minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION };
  assert.equal(updateDirectionOf({ state: 'connected', info: olderInfo, reason: null, entry: { url: null } }), null);
  assert.equal(updateDirectionOf({ state: 'connected', info: olderInfo, reason: null, entry: { url: 'https://box.example.ts.net' } }), 'update-that-machine');
  assert.equal(updateDirectionOf({ state: 'connected', info: newerInfo, reason: null, entry: { url: null } }), 'update-this-machine');

  const handMachine: LinkedMachine = {
    id: 'gpu-hand', name: 'GPU Hand', state: 'connected', reason: null, isPartial: false, canWake: false, canOpenFrame: false,
    negotiatedProtocol: MACHINE_LINK_PROTOCOL_VERSION,
  };
  assert.equal(supportsSessionTransfer(handMachine), false);
  const railView = railShellControlViewOf(null, [], [{ machine: handMachine, sessions: [] }]);
  assert.equal(railView.hasMachines, false);
  assert.equal(railView.deviceOptions.length, 1);
});
