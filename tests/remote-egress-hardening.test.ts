import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import type { ChildMachines } from '../server/machines/child-machines.ts';
import { configOwnedKeys } from '../server/machines/core/config-owned-keys.ts';
import { mintCertificateAuthority, mintLeafCertificate } from '../server/sandbox/core/mitm-cert-core.ts';
import { homeEgressBaseUrlOf, normalizedWsClose, peerSupportsHomeEgress } from '../server/sandbox/core/remote-egress-core.ts';
import { createMitmCA, disposeMitmCA, secureContextFor } from '../server/sandbox/mitm-ca.ts';
import { createRemoteEgressGateway } from '../server/sandbox/remote-egress-gateway.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { Session } from '../session/sessions.ts';
import {
  MACHINE_EGRESS_MIN_PROTOCOL_VERSION,
  MACHINE_LINK_MIN_PROTOCOL_VERSION,
} from '../shared/contracts/machines.ts';
import type { PlacementRecordFile } from '../shared/contracts/machines.ts';
import type { SpawnedChildFile } from '../shared/contracts/spawned-children.ts';
import { AgentReadReply } from '../shared/contracts/session.ts';
import { SHARED_EGRESS_ORIGIN } from './helpers/egress-harness.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { git } from './helpers/git-fixture.ts';
import { waitFor } from './helpers/wait-for.ts';

function tlsRoundtripWithContext(context: tls.SecureContext, caPem: string, servername: string | undefined, host = '127.0.0.1'): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((rawSocket) => {
      const tlsSocket = new tls.TLSSocket(rawSocket, { isServer: true, secureContext: context });
      tlsSocket.once('secure', () => { tlsSocket.end('tls-ok'); });
      tlsSocket.on('error', () => { rawSocket.destroy(); });
    });
    server.once('error', reject);
    server.listen(0, host, () => {
      const bound = server.address();
      if (bound === null || typeof bound === 'string') { server.close(); reject(new Error('missing TLS port')); return; }
      const client = tls.connect({
        host, port: bound.port, ca: caPem, rejectUnauthorized: true,
        ...(servername === undefined ? {} : { servername }),
      });
      let received = '';
      client.on('data', (chunk: Buffer) => { received += chunk.toString('utf8'); });
      client.once('end', () => { client.destroy(); server.close(() => resolve(received)); });
      client.once('error', (tlsError) => { client.destroy(); server.close(() => reject(tlsError)); });
    });
  });
}

test('pure-Node MITM CA and leaf minter pass real TLS verification for DNS, IPv4, IPv6, refresh near expiry, cap cache, and dispose cleanly', async (testContext) => {
  let nowMs = Date.now();
  const ca = await createMitmCA(() => nowMs);
  testContext.after(async () => { await disposeMitmCA(ca); });

  const caCert = new crypto.X509Certificate(ca.minted.certPem);
  assert.equal(caCert.ca, true);
  assert.equal(fs.existsSync(ca.certPath), true);
  assert.equal(fs.existsSync(ca.trustBundlePath), true);
  assert.ok(fs.readFileSync(ca.trustBundlePath, 'utf8').includes(ca.minted.certPem));

  const mintedLeaf = mintLeafCertificate(ca.minted, 'api.anthropic.com', nowMs);
  const leafCert = new crypto.X509Certificate(mintedLeaf.certChainPem);
  assert.equal(leafCert.ca, false);
  assert.equal(leafCert.checkHost('api.anthropic.com'), 'api.anthropic.com');
  assert.equal(leafCert.checkHost('evil.example'), undefined);
  assert.equal(leafCert.verify(caCert.publicKey), true);

  const dnsContext = secureContextFor(ca, 'api.anthropic.com', () => nowMs);
  assert.equal(await tlsRoundtripWithContext(dnsContext, ca.minted.certPem, 'api.anthropic.com'), 'tls-ok');

  const ipv4Context = secureContextFor(ca, '127.0.0.1', () => nowMs);
  assert.equal(await tlsRoundtripWithContext(ipv4Context, ca.minted.certPem, undefined, '127.0.0.1'), 'tls-ok');

  const ipv6Leaf = mintLeafCertificate(ca.minted, '::1', nowMs);
  const ipv6Cert = new crypto.X509Certificate(ipv6Leaf.certChainPem);
  assert.equal(ipv6Cert.checkIP('::1'), '::1');

  assert.equal(secureContextFor(ca, 'api.anthropic.com', () => nowMs), dnsContext);
  nowMs += 6.7 * 24 * 60 * 60 * 1000;
  const refreshedContext = secureContextFor(ca, 'api.anthropic.com', () => nowMs);
  assert.notEqual(refreshedContext, dnsContext);

  for (let index = 0; index < 70; index += 1) {
    secureContextFor(ca, `host-${index}.example.com`, () => nowMs);
  }
  assert.equal(ca.leafContexts.size, 64);

  const caDir = ca.dir;
  await disposeMitmCA(ca);
  assert.equal(fs.existsSync(caDir), false);
  assert.equal(ca.leafContexts.size, 0);

  const standaloneCa = mintCertificateAuthority(Date.now());
  assert.equal(new crypto.X509Certificate(standaloneCa.certPem).ca, true);
});

test('homeEgressBaseUrlOf appends bound port for bare loopback hosts, normalizedWsClose preserves valid UTF-8 <= 123 bytes, and peer protocol floor is 30', () => {
  assert.equal(homeEgressBaseUrlOf({ publicHost: '127.0.0.1' }, 38912), 'http://127.0.0.1:38912');
  assert.equal(homeEgressBaseUrlOf({ publicHost: 'localhost' }, 38912), 'http://localhost:38912');
  assert.equal(homeEgressBaseUrlOf({ publicHost: '[::1]' }, 38912), 'http://[::1]:38912');
  assert.equal(homeEgressBaseUrlOf({ publicHost: '127.0.0.1' }, 80), 'http://127.0.0.1');
  assert.equal(homeEgressBaseUrlOf({ publicHost: '127.0.0.1:4444' }, 38912), 'http://127.0.0.1:4444');
  assert.equal(homeEgressBaseUrlOf({ publicHost: 'home.example.ts.net' }, 38912), 'https://home.example.ts.net');
  assert.equal(homeEgressBaseUrlOf({ publicHost: '127.0.0.1' }, null), null);

  const multiByteReason = Buffer.from('\u20ac'.repeat(50), 'utf8');
  const closed = normalizedWsClose(1000, multiByteReason);
  assert.equal(closed.code, 1000);
  assert.ok(Buffer.byteLength(closed.reason, 'utf8') <= 123);
  assert.equal(closed.reason.includes('\uFFFD'), false);
  assert.equal(normalizedWsClose(1006, Buffer.from('abnormal')).code, null);

  assert.equal(MACHINE_EGRESS_MIN_PROTOCOL_VERSION, 30);
  assert.equal(peerSupportsHomeEgress(29), false);
  assert.equal(peerSupportsHomeEgress(30), true);
});

test('remote restore ends persisted isHomeEgress children fail-closed without spawning a PTY and is idempotent across restarts', async (testContext) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-restore-'));
  testContext.after(() => { fs.rmSync(tempRoot, { recursive: true, force: true }); });
  const configPath = path.join(tempRoot, 'config.json');
  const spawnedFolder = path.join(tempRoot, 'spawned-children');
  const repoDir = path.join(tempRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const childId = `agent-spawn-${crypto.randomUUID()}`;
  const homeId = crypto.randomUUID();
  const { keyOf } = configOwnedKeys(configPath);
  const childFilePath = path.join(spawnedFolder, `${keyOf(childId)}.json`);
  fs.mkdirSync(path.dirname(childFilePath), { recursive: true });
  const storedChild: SpawnedChildFile = {
    version: 1,
    child: {
      project: { id: childId, name: 'egress-worker', path: repoDir },
      agentId: 'claude-code',
      agentDepth: 1,
      parentId: 'parent-home-1',
      brief: 'run using home subscription',
      doneMeans: [],
      usesBrowserExtension: false,
      hadWorktree: false,
      ending: null,
      reportPhase: 'open',
      toParent: { unread: [], nextSeq: 1, droppedCount: 0 },
      toChild: { unread: [], nextSeq: 1, droppedCount: 0 },
      heldFor: { homeId, deviceId: 'dev-home-1', linkKind: 'hand', parentName: 'home-parent', isWorktreeKept: false, withdrawnSeqs: [] },
      isHomeEgress: true,
    },
  };
  fs.writeFileSync(childFilePath, JSON.stringify(storedChild, null, 2));

  let makeSessionCalls = 0;
  const bootRemote = () => createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [] },
    agentSessions: new Map(),
    listAllSessions: () => [],
    listBoardSessions: () => [],
    makeSession: () => { makeSessionCalls += 1; throw new Error('isHomeEgress child must never launch a PTY on restart'); },
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: { run: (task) => Promise.resolve(task()) },
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    spawnedChildRecord: { folderPath: spawnedFolder, configPath },
    linkedHomes: { send: () => {}, isTrusted: () => true },
    logger: { warn: () => {} },
  });

  const firstBoot = bootRemote();
  const firstRestored = firstBoot.spawnedChildren.restore();
  assert.equal(makeSessionCalls, 0);
  assert.equal(firstRestored.sessionsById.size, 0);
  assert.equal(firstRestored.projects.length, 0);
  const firstReplay = firstBoot.homeChildren.startReplay({ homeId, deviceId: 'dev-home-1', linkKind: 'hand' });
  const firstMessageFrame = firstReplay.nextFrame();
  assert.equal(firstMessageFrame?.type, 'child-news');
  assert.ok(firstMessageFrame.message?.text.includes('home-subscription egress bridge does not survive a restart'));
  const firstEndFrame = firstReplay.nextFrame();
  assert.equal(firstEndFrame?.type, 'child-news');
  assert.equal(firstEndFrame.hasEnded, true);
  await firstBoot.spawnedChildren.settle();

  const persistedAfterFirst = JSON.parse(fs.readFileSync(childFilePath, 'utf8')) as SpawnedChildFile;
  assert.equal(persistedAfterFirst.child.ending?.isSettled, true);
  assert.equal(persistedAfterFirst.child.toParent.unread.length, 1);

  const secondBoot = bootRemote();
  const secondRestored = secondBoot.spawnedChildren.restore();
  assert.equal(makeSessionCalls, 0);
  assert.equal(secondRestored.sessionsById.size, 0);
  await secondBoot.spawnedChildren.settle();
  const persistedAfterSecond = JSON.parse(fs.readFileSync(childFilePath, 'utf8')) as SpawnedChildFile;
  assert.equal(persistedAfterSecond.child.toParent.unread.length, 1);
});

test('home restart ends adopted isHomeEgress placements fail-closed and queues remote close once hand reconnects', async (testContext) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-home-adopt-'));
  testContext.after(() => { fs.rmSync(tempRoot, { recursive: true, force: true }); });
  const configPath = path.join(tempRoot, 'config.json');
  const placementsPath = path.join(tempRoot, 'placements.json');
  const repoDir = path.join(tempRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const childId = `agent-spawn-${crypto.randomUUID()}`;
  const { keyOf } = configOwnedKeys(configPath);
  const recordFile: PlacementRecordFile = {
    version: 1,
    placements: {
      [keyOf(childId)]: {
        childId,
        childName: 'egress-hand-child',
        agentId: 'claude-code',
        machineId: 'hand-1',
        machineName: 'Hand 1',
        parentId: 'parent-home',
        readThroughSeq: 0,
        machineDroppedCount: 0,
        unreadDroppedCount: 0,
        hasEnded: false,
        linkKind: 'hand',
        handDeviceId: 'dev-hand-1',
        isHomeEgress: true,
      },
    },
  };
  fs.writeFileSync(placementsPath, JSON.stringify(recordFile, null, 2));

  const parent = new Session({ id: 'parent-home', name: 'parent-home', path: repoDir, resumeSessionId: 'conv-12345678', ptySpawn: () => fakePty() });
  const events: ChildMachines['events'] = new EventEmitter();
  let isHandConnected = false;
  const askedRoutes: Array<{ route: string; body: object }> = [];
  const handView = () => ({
    entry: { id: 'hand-1', name: 'Hand 1', url: null, wakeCommand: null, sleepCommand: null, wakeDeadlineSeconds: null, idleSleepMinutes: null },
    state: 'connected' as const,
    reason: null,
    info: { protocol: MACHINE_EGRESS_MIN_PROTOCOL_VERSION, minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION, name: 'Hand 1', build: '0.78.1', liveSessionCount: 0, memoryAvailableMb: 2048, nextSessionWakeAt: null },
    sessions: [], isPartial: false, problem: null, failedSleep: null, localAgents: ['claude-code'], localLoginAgents: [],
  });
  const agentApi = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [] },
    agentSessions: new Map(),
    listAllSessions: () => [parent],
    listBoardSessions: () => [parent],
    makeSession: () => { throw new Error('local spawn unused'); },
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: { run: (task) => Promise.resolve(task()) },
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    placementRecord: { filePath: placementsPath, configPath },
    machines: {
      views: () => (isHandConnected ? [handView()] : []),
      ensureUp: async () => null,
      ask: async (_machineId, route, body) => { askedRoutes.push({ route, body }); return { kind: 'answered', status: 200, reply: { ok: true } }; },
      uploadBundle: async () => ({ kind: 'answered', status: 200, reply: { ok: true } }),
      replyToSession: async () => ({ kind: 'unanswered' }),
      hasHand: () => isHandConnected,
      handDeviceIdOf: () => (isHandConnected ? 'dev-hand-1' : null),
      isDeviceTrusted: () => true,
      events,
    },
    logger: { warn: () => {} },
  });

  agentApi.placedChildren.adoptStoredPlacements();
  const readReply = AgentReadReply.parse((await agentApi.handle(parent, 'read', { child: childId })).body);
  const notice = readReply.channels.flatMap(({ entries }) => entries).find((entry) => entry.text.includes('ephemeral home-subscription egress grant ended'));
  assert.ok(notice !== undefined, 'expected waking notice when home restarted an isHomeEgress placement');

  isHandConnected = true;
  events.emit('change', handView(), null);
  await waitFor(() => askedRoutes.some(({ route }) => route.endsWith(`/${childId}/close`)), 'owed close delivered on hand reconnect', 3_000);
  const closeCall = askedRoutes.find(({ route }) => route.endsWith(`/${childId}/close`));
  assert.deepEqual(closeCall?.body, { discard: false, cause: 'parent-ended' });
});

test('placement spawn revokes issued egress grant if machines.ask throws', async (testContext) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-throw-'));
  testContext.after(() => { fs.rmSync(tempRoot, { recursive: true, force: true }); });
  const claudeDir = path.join(tempRoot, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-throw' } }));
  const repoDir = path.join(tempRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(['init', '-q', repoDir]);
  git(['remote', 'add', 'origin', SHARED_EGRESS_ORIGIN], repoDir);

  const gateway = createRemoteEgressGateway({
    modelLogins: { readModelToken: async () => 'tok-throw', readKeyringLogin: async () => ({ refusal: 'none' }), watchLogin: () => ({ ready: Promise.resolve(), unwatch: () => {} }), refreshIfDue: async () => {} },
    isRemoteRequest: () => true, isDeviceTrusted: () => true, homeDir: tempRoot, env: {}, logger: { warn: () => {} },
  });
  testContext.after(() => { gateway.stop(); });
  const parent = new Session({ id: 'parent-throw', name: 'parent-throw', path: repoDir, ptySpawn: () => fakePty() });
  const events: ChildMachines['events'] = new EventEmitter();
  const agentApi = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [] },
    agentSessions: new Map(),
    listAllSessions: () => [parent],
    listBoardSessions: () => [parent],
    makeSession: () => { throw new Error('local spawn unused'); },
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: { run: (task) => Promise.resolve(task()) },
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    repoClones: { originUrl: async () => SHARED_EGRESS_ORIGIN, cloneRepository: async () => ({ ok: false, error: 'unused' }) },
    machines: {
      views: () => [{
        entry: { id: 'hand-1', name: 'Hand 1', url: null, wakeCommand: null, sleepCommand: null, wakeDeadlineSeconds: null, idleSleepMinutes: null },
        state: 'connected', reason: null, info: { protocol: MACHINE_EGRESS_MIN_PROTOCOL_VERSION, minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION, name: 'Hand 1', build: '0.78.1', liveSessionCount: 0, memoryAvailableMb: 2048, nextSessionWakeAt: null },
        sessions: [], isPartial: false, problem: null, failedSleep: null, localAgents: ['claude-code'], localLoginAgents: [],
      }],
      ensureUp: async () => null,
      ask: async () => { throw new Error('simulated transport explosion'); },
      uploadBundle: async () => ({ kind: 'answered', status: 200, reply: { ok: true } }),
      replyToSession: async () => ({ kind: 'unanswered' }),
      hasHand: () => true, handDeviceIdOf: () => null, handLocalAgentsOf: () => ['claude-code'], handLocalLoginAgentsOf: () => [],
      events,
    },
    remoteEgress: gateway,
    egressBaseUrl: () => 'http://127.0.0.1:45555',
    sharedEgressAuthority: null,
    logger: { warn: () => {} },
  });

  await assert.rejects(() => agentApi.handle(parent, 'spawn', { prompt: 'boom', machine: 'Hand 1', agent: 'claude-code' }), /simulated transport explosion/);
  assert.equal(gateway.activeGrantCount(), 0);
});
