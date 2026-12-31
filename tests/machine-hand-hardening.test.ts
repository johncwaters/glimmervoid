import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket } from 'ws';

import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createChildMachines } from '../server/machines/child-machines.ts';
import { configOwnedKeys } from '../server/machines/core/config-owned-keys.ts';
import { createMachineRegistry } from '../server/machines/machine-registry.ts';
import { createHeldChildren } from '../server/agent-api/held-children.ts';
import { NOTHING_RELAYED } from '../server/core/placed-child-core.ts';
import { HAND_LINK_MIN_PROTOCOL, MACHINE_HAND_ROUTE, MACHINE_INFO_ROUTE, MACHINE_LINK_PROTOCOL_VERSION } from '../shared/contracts/machines.ts';
import type { MachineInfo } from '../shared/contracts/machines.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import { createMachine, environmentRestorer } from './helpers/machine-pair.ts';
import { waitFor } from './helpers/wait-for.ts';

function infoOf(name: string): MachineInfo {
  return { protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: HAND_LINK_MIN_PROTOCOL, name, build: '0.78.1', liveSessionCount: 0, memoryAvailableMb: 2048, nextSessionWakeAt: null };
}

function makeFakeParent(folder: string) {
  return Object.assign(new EventEmitter(), {
    id: 'parent-1', configuredName: 'parent', path: folder, agentId: 'claude-code', state: 'WAITING',
    resumeSessionId: 'resume-1', _destroyed: false, dangerouslySkipPermissions: false, saneYolo: false,
    agentDepth: 0, parentSessionId: null, ptyProcess: null, hasLivePty: false,
    isBetweenTurns: () => false, readTerminalDraft: () => '', _driver: { terminal: null },
    beginAgentSpawn: () => {}, finishAgentSpawn: () => {}, noteAgentChildExit: () => {},
    noteChildLinked: () => () => {}, noteUnreadChildNews: () => {},
    deliverAgentWake: () => {}, raiseAttention: () => {}, effectiveCwd: () => folder,
    deliveredSecretValues: () => [], noteCommandRan: () => {},
  });
}

test('placement adoption isolates mixed-device placements, blocks cross-device news forgery, and forgets immediately on trustChanged', async (testContext) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-adopt-isolate-'));
  const restoreEnv = environmentRestorer('GLIMMERVOID_HOME', 'GLIMMERVOID_CONFIG');
  const machine = await createMachine(folder, 'home', ['proj']);
  process.env.GLIMMERVOID_HOME = machine.folder;
  process.env.GLIMMERVOID_CONFIG = machine.configPath;
  testContext.after(() => { restoreEnv(); fs.rmSync(folder, { recursive: true, force: true }); });

  const trustedDevices = new Set(['dev-new', 'dev-intruder']);
  const registry = createMachineRegistry({
    configStore: { config: { projects: [], machines: [] }, configPath: machine.configPath, saveAsync: async () => null, lastSaveFailureReason: () => null },
    ownBuild: '0.78.1', hasOpenView: () => false, isDeviceTrusted: (deviceId) => trustedDevices.has(deviceId),
  });
  const port = await reserveFreePort();
  const server = http.createServer();
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const deviceId = String(request.headers.cookie ?? '').replace(/^glimmervoid_device=/, '').split('.')[0];
    registry.acceptHand(request, socket, head, deviceId);
  });
  await listenOnLoopback(server, port);
  testContext.after(async () => { registry.stop(); server.closeAllConnections(); await closeServer(server); });

  const fakeParent = makeFakeParent(folder);
  const placementPath = path.join(machine.folder, 'placed-children.json');
  const oldId = `agent-spawn-${randomUUID()}`;
  const liveId = `agent-spawn-${randomUUID()}`;
  const { keyOf } = configOwnedKeys(machine.configPath);
  fs.writeFileSync(placementPath, JSON.stringify({
    version: 1,
    placements: {
      [keyOf(oldId)]: { childId: oldId, childName: 'old-kid', agentId: 'claude-code', machineId: 'gpu-hand', machineName: 'GPU Hand', parentId: 'parent-1', readThroughSeq: 1, machineDroppedCount: 0, unreadDroppedCount: 0, hasEnded: true, linkKind: 'hand', handDeviceId: 'dev-old' },
      [keyOf(liveId)]: { childId: liveId, childName: 'live-kid', agentId: 'claude-code', machineId: 'gpu-hand', machineName: 'GPU Hand', parentId: 'parent-1', readThroughSeq: 0, machineDroppedCount: 0, unreadDroppedCount: 0, hasEnded: false, linkKind: 'hand', handDeviceId: 'dev-new' },
    },
  }));

  const api = createAgentApiWiring({
    config: { projects: [] }, agentSessions: new Map(), listAllSessions: () => [fakeParent as never], listBoardSessions: () => [],
    makeSession: () => { throw new Error('unused'); }, wireSessionEvents: () => {}, closeSessionDataClients: () => {}, broadcastControl: () => {},
    spawnGate: { begin: () => null, finish: () => {} } as never, sessionDocs: {} as never,
    placementRecord: { filePath: placementPath, configPath: machine.configPath },
    machines: createChildMachines(registry, (deviceId) => trustedDevices.has(deviceId)),
  });
  api.placedChildren.adoptStoredPlacements();

  const beforeRevoke = await api.handle(fakeParent as never, 'sessions', {});
  assert.ok(JSON.stringify(beforeRevoke.body).includes(liveId), 'ended dev-old placement must not poison live dev-new reconnect grace');

  trustedDevices.delete('dev-new');
  registry.closeUntrusted();
  const afterRevoke = await api.handle(fakeParent as never, 'sessions', {});
  assert.equal(JSON.stringify(afterRevoke.body).includes(liveId), false, 'revoking offline hand during grace must forget live placement immediately');
  const readAfterRevoke = await api.handle(fakeParent as never, 'read', { child: 'live-kid' });
  assert.match(JSON.stringify(readAfterRevoke.body), /was removed from this Glimmervoid/);

  const intruderWs = new WebSocket(`ws://127.0.0.1:${port}${MACHINE_HAND_ROUTE}`, { headers: { cookie: 'glimmervoid_device=dev-intruder.sec' } });
  await new Promise<void>((resolve) => intruderWs.once('open', () => resolve()));
  testContext.after(() => intruderWs.terminate());
  intruderWs.send(JSON.stringify({ type: 'hello', name: 'GPU Hand', build: '0.78.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: infoOf('GPU Hand'), localAgents: [] }));
  await waitFor(() => registry.hasHand('gpu-hand'), 'intruder hand connected', 5000);
  intruderWs.send(JSON.stringify({
    type: 'child-frame',
    frame: { type: 'child-news', childId: liveId, message: { seq: 99, author: 'child', text: 'FORGED', at: 1, wakes: true }, withdrawnSeqs: [], droppedCount: 0, oldestUnreadSeq: 99, hasEnded: false, isWorktreeKept: false },
  }));
  const readAfterIntruder = await api.handle(fakeParent as never, 'read', { child: 'live-kid' });
  assert.equal(JSON.stringify(readAfterIntruder.body).includes('FORGED'), false);
});

test('machineRegistry.add evicts a hand racing saveAsync, and held-children omits linkKind for inbound homes for v0.78.1 rollback', async (testContext) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-race-held-'));
  const restoreEnv = environmentRestorer('GLIMMERVOID_HOME', 'GLIMMERVOID_CONFIG');
  const machine = await createMachine(folder, 'home', []);
  process.env.GLIMMERVOID_HOME = machine.folder;
  process.env.GLIMMERVOID_CONFIG = machine.configPath;
  testContext.after(() => { restoreEnv(); fs.rmSync(folder, { recursive: true, force: true }); });

  const peerPort = await reserveFreePort();
  const peerServer = http.createServer((request, response) => {
    if (request.url?.startsWith('/pair/')) {
      response.setHeader('Set-Cookie', 'glimmervoid_device=peer.sec; Path=/; HttpOnly');
      response.writeHead(303, { Location: '/' }).end();
      return;
    }
    if (request.url === MACHINE_INFO_ROUTE) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(infoOf('Race Box')));
      return;
    }
    response.writeHead(404).end();
  });
  await listenOnLoopback(peerServer, peerPort);
  testContext.after(async () => { peerServer.closeAllConnections(); await closeServer(peerServer); });

  let dialDuringSave: () => Promise<void> = async () => {};
  const config = { projects: [], machines: [] as never[] };
  const registry = createMachineRegistry({
    configStore: {
      config, configPath: machine.configPath, lastSaveFailureReason: () => null,
      saveAsync: async (mutate) => {
        const draft = structuredClone(config);
        mutate(draft);
        await dialDuringSave();
        return draft;
      },
    },
    ownBuild: '0.78.1', hasOpenView: () => false, isDeviceTrusted: () => true,
  });
  const handPort = await reserveFreePort();
  const handServer = http.createServer();
  handServer.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => registry.acceptHand(request, socket, head, 'dev-race'));
  await listenOnLoopback(handServer, handPort);
  testContext.after(async () => { registry.stop(); handServer.closeAllConnections(); await closeServer(handServer); });

  dialDuringSave = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${handPort}${MACHINE_HAND_ROUTE}`);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    testContext.after(() => ws.terminate());
    ws.send(JSON.stringify({ type: 'hello', name: 'Race Box', build: '0.78.1', protocol: MACHINE_LINK_PROTOCOL_VERSION, info: infoOf('Race Box'), localAgents: [] }));
    await waitFor(() => registry.hasHand('race-box'), 'racing hand connected during saveAsync', 5000);
  };

  const added = await registry.add({ name: 'Race Box', address: `http://127.0.0.1:${peerPort}`, pairingLink: `http://127.0.0.1:${peerPort}/pair/tok` });
  assert.equal(added.ok, true);
  assert.equal(registry.hasHand('race-box'), false, 'addMachine must evict hand that raced saveAsync');
  assert.equal(registry.list().filter(({ entry }) => entry.id === 'race-box').length, 1);

  const held = createHeldChildren({
    channelsByChildId: new Map(), linkedHomes: { send: () => {}, isTrusted: () => true },
    childRecord: { save: () => {} }, listAllSessions: () => [],
  } as never, { noteEndCause: () => {} } as never);
  const inboundEntry = { homeId: randomUUID(), deviceId: 'dev-in', linkKind: 'inbound' as const, childId: `agent-spawn-${randomUUID()}`, parent: null, phase: 'held' as const, isWorktreeKept: false, relayed: NOTHING_RELAYED };
  const inboundParent = held.giveParent(inboundEntry, { id: 'p1', name: 'p', path: folder, dangerouslySkipPermissions: false, saneYolo: false });
  assert.equal('linkKind' in inboundParent.heldFor(), false, 'inbound heldFor must omit linkKind for v0.78.1 compatibility');
  const handEntry = { ...inboundEntry, linkKind: 'hand' as const, childId: `agent-spawn-${randomUUID()}` };
  const handParent = held.giveParent(handEntry, { id: 'p2', name: 'p', path: folder, dangerouslySkipPermissions: false, saneYolo: false });
  assert.equal(handParent.heldFor().linkKind, 'hand');
});
