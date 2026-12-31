import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createBackend } from '../server/backend/backend.ts';
import { createConfigStore, DEFAULT_CONFIG } from '../server/config-store.ts';
import { remotePublicOriginOf } from '../server/core/remote-config.ts';
import type { ChildMachines } from '../server/machines/child-machines.ts';
import { createMachineWiring } from '../server/machines/machine-wiring.ts';
import { mintCertificateAuthority } from '../server/sandbox/core/mitm-cert-core.ts';
import { isRedirectStatus, sanitizeEgressResponseHeaders, validateReceivedEgressGrant } from '../server/sandbox/core/remote-egress-core.ts';
import { createMitmCA, disposeMitmCA } from '../server/sandbox/mitm-ca.ts';
import { createSharedEgressBridgeAuthority, prepareRemoteEgressLaunch } from '../server/sandbox/remote-egress-bridge.ts';
import { createRemoteEgressGateway } from '../server/sandbox/remote-egress-gateway.ts';
import type { RemoteEgressUpstream } from '../server/sandbox/remote-egress-gateway.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { egressAgentHomesRoot, holdPreparedAgentHome, releaseAgentHome, releaseEveryUnheldAgentHomeSecrets } from '../session/agent-home.ts';
import { CODEX_HOME_PROFILE, PLACEHOLDER_TOKEN } from '../session/core/agent-home-core.ts';
import { Session } from '../session/sessions.ts';
import {
  MACHINE_EGRESS_MIN_PROTOCOL_VERSION,
  MACHINE_EGRESS_REQUEST_SUFFIX,
  MACHINE_EGRESS_ROUTE,
  MACHINE_EGRESS_SOCKET_SUFFIX,
  MACHINE_HAND_ROUTE,
  MACHINE_INFO_ROUTE,
  MACHINE_LINK_MIN_PROTOCOL_VERSION,
  MACHINE_LINK_PROTOCOL_VERSION,
  REMOTE_EGRESS_WIRE_PROFILE,
} from '../shared/contracts/machines.ts';
import type { HandWireFrame, MachineEgressGrant, MachineSpawnRequest } from '../shared/contracts/machines.ts';
import { bindEphemeralServer, httpsViaProxy, openConnectTunnel, SHARED_EGRESS_ORIGIN } from './helpers/egress-harness.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { git } from './helpers/git-fixture.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import { environmentRestorer, REPO_ROOT } from './helpers/machine-pair.ts';
import { waitFor } from './helpers/wait-for.ts';

function sendRawUpgradeAndRead(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.write(rawRequest); });
    let reply = '';
    socket.on('data', (chunk: Buffer) => { reply += chunk.toString('latin1'); });
    socket.once('close', () => resolve(reply));
    socket.once('error', reject);
  });
}

async function wsHandshakeViaProxy(proxyUrl: string, host: string, requestPath: string, caPem: Buffer, subprotocols?: string): Promise<string> {
  const tunnel = await openConnectTunnel(proxyUrl, `${host}:443`);
  const tlsSocket = tls.connect({ socket: tunnel, servername: host, ca: caPem });
  await new Promise<void>((resolve, reject) => { tlsSocket.once('secureConnect', resolve); tlsSocket.once('error', reject); });
  const wsKey = crypto.randomBytes(16).toString('base64');
  const protoLine = subprotocols === undefined ? '' : `Sec-WebSocket-Protocol: ${subprotocols}\r\n`;
  tlsSocket.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n${protoLine}\r\n`);
  return new Promise((resolve, reject) => {
    let incoming = '';
    let isResolved = false;
    const finish = (value: string): void => {
      if (isResolved) return;
      isResolved = true;
      tlsSocket.destroy();
      resolve(value);
    };
    tlsSocket.on('data', (chunk: Buffer) => {
      incoming += chunk.toString('latin1');
      const endAt = incoming.indexOf('\r\n\r\n');
      if (endAt >= 0) finish(incoming.slice(0, endAt));
    });
    tlsSocket.once('close', () => finish('closed'));
    tlsSocket.once('error', (tlsError) => { if (!isResolved) { isResolved = true; reject(tlsError); } });
  });
}

test('close refusal revokes grant immediately, disowned spawn race aborts cleanly, and stalled keyring probe never blocks hand hello', async (testContext) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-fix1-'));
  const claudeDir = path.join(tempRoot, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-close-refuse' } }));
  const repoDir = path.join(tempRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(['init', '-q', repoDir]);
  git(['remote', 'add', 'origin', SHARED_EGRESS_ORIGIN], repoDir);

  const gateway = createRemoteEgressGateway({
    modelLogins: { readModelToken: async () => 'tok-close-refuse', readKeyringLogin: async () => ({ refusal: 'none' }), watchLogin: () => ({ ready: Promise.resolve(), unwatch: () => {} }), refreshIfDue: async () => {} },
    isRemoteRequest: () => true, isDeviceTrusted: () => true, homeDir: tempRoot, env: {}, logger: { warn: () => {} },
  });
  const parent = new Session({ id: 'parent-close', name: 'parent-close', path: repoDir, ptySpawn: () => fakePty() });
  const events: ChildMachines['events'] = new EventEmitter();
  const agentApi = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [] },
    agentSessions: new Map(), listAllSessions: () => [parent], listBoardSessions: () => [parent],
    makeSession: () => { throw new Error('unused'); }, wireSessionEvents: () => {}, closeSessionDataClients: () => {}, broadcastControl: () => {},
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
      ask: async (_machineId, route) => (route.endsWith('/close') ? { kind: 'answered', status: 500, reply: { ok: false, error: 'refused close' } } : { kind: 'answered', status: 200, reply: { ok: true } }),
      uploadBundle: async () => ({ kind: 'answered', status: 200, reply: { ok: true } }),
      replyToSession: async () => ({ kind: 'unanswered' }),
      hasHand: () => true, handDeviceIdOf: () => null, handLocalAgentsOf: () => ['claude-code'], handLocalLoginAgentsOf: () => [], events,
    },
    remoteEgress: gateway, egressBaseUrl: () => null, sharedEgressAuthority: null, logger: { warn: () => {} },
  });

  const spawned = await agentApi.handle(parent, 'spawn', { prompt: 'run', machine: 'Hand 1', agent: 'claude-code' });
  assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
  assert.equal(gateway.activeGrantCount(), 1);
  const childId = String((spawned.body as { sessionId: string }).sessionId);
  const closeReply = await agentApi.handle(parent, 'close', { child: childId, discard: true });
  assert.equal(closeReply.status, 502);
  assert.equal(gateway.activeGrantCount(), 0, 'close must revoke egress grant even if remote refuses /close');

  const authorityGate: { release: (() => void) | null } = { release: null };
  let makeSessionCalls = 0;
  const realAuthority = createSharedEgressBridgeAuthority();
  const pausedAuthority = {
    ensureReady: async () => {
      await new Promise<void>((resolve) => { authorityGate.release = resolve; });
      return realAuthority.ensureReady();
    },
    trackBridge: realAuthority.trackBridge,
    dispose: realAuthority.dispose,
  };
  const remoteApi = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, projects: [{ id: 'p1', name: 'repo', path: repoDir }] },
    agentSessions: new Map(), listAllSessions: () => [], listBoardSessions: () => [],
    makeSession: () => { makeSessionCalls += 1; throw new Error('disowned child must not spawn'); },
    wireSessionEvents: () => {}, closeSessionDataClients: () => {}, broadcastControl: () => {},
    spawnGate: { run: (task) => Promise.resolve(task()) },
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    repoClones: { originUrl: async () => SHARED_EGRESS_ORIGIN, cloneRepository: async () => ({ ok: false, error: 'unused' }) },
    sharedEgressAuthority: pausedAuthority, logger: { warn: () => {} },
  });
  const home = { homeId: crypto.randomUUID(), deviceId: 'dev-1', linkKind: 'hand' as const, homeOrigin: 'https://home.example.ts.net' };
  const raceChildId = `agent-spawn-${crypto.randomUUID()}`;
  const raceRequest: MachineSpawnRequest = {
    childId: raceChildId, childName: 'race-child',
    parent: { id: 'p-race', name: 'p', skipsPermissions: true, saneYolo: true },
    repositoryKey: 'example/shared', integrationBranch: null, work: { prompt: 'hi', agent: 'claude-code' },
    egressGrant: {
      grantId: 'cccccccccccccccccccccccccccccccc', token: 'race-secret-token-0123456789abcdef',
      agent: 'claude-code', hosts: ['api.anthropic.com'], placeholderAuthJson: null, placeholderEnv: { CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN },
    },
  };
  const pendingSpawn = remoteApi.homeChildren.spawn(home, raceRequest);
  await waitFor(() => authorityGate.release !== null, 'paused inside prepareChildEgress', 3_000);
  const disownReply = await remoteApi.homeChildren.close(home, raceChildId, { discard: false, cause: 'parent-ended' });
  assert.equal(disownReply.status, 200);
  authorityGate.release?.();
  const spawnOutcome = await pendingSpawn;
  assert.equal(spawnOutcome.status, 409);
  assert.equal(spawnOutcome.body.ok, false);
  assert.equal(makeSessionCalls, 0);

  const configPath = path.join(tempRoot, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ port: 4100, projects: [], repoRoots: [] }));
  const restoreEnv = environmentRestorer('GLIMMERVOID_CONFIG');
  process.env.GLIMMERVOID_CONFIG = configPath;
  const configStore = createConfigStore();
  const handServer = http.createServer((request, response) => {
    if (request.url?.startsWith('/pair/')) { response.writeHead(200, { 'set-cookie': 'glimmervoid_device=dev-stall.sig; Path=/; HttpOnly' }).end('ok'); return; }
    if (request.url === MACHINE_INFO_ROUTE) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION,
        name: 'home', build: '0.78.1', liveSessionCount: 0, memoryAvailableMb: 2048, nextSessionWakeAt: null,
      }));
      return;
    }
    response.writeHead(404).end();
  });
  const handWss = new WebSocketServer({ server: handServer, path: MACHINE_HAND_ROUTE });
  const gotHello = new Promise<Extract<HandWireFrame, { type: 'hello' }>>((resolve) => {
    handWss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as HandWireFrame;
        if (frame.type === 'hello') {
          socket.send(JSON.stringify({ type: 'hello-ack', homeId: crypto.randomUUID(), machineId: 'stall-hand', deviceId: 'dev-stall', protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION }));
          resolve(frame);
        }
      });
    });
  });
  const handPort = await bindEphemeralServer(handServer);
  const wiring = createMachineWiring({
    configStore, build: '0.78.1', remoteListenerPort: () => null,
    remoteAuth: { isDeviceTrusted: () => true, isOwner: () => true, trustOf: () => 'remote', authenticate: () => ({ device: null }) },
    listSessions: () => [], homeChildren: () => null, pendingWakesBySession: () => [], broadcast: () => {},
    notifications: () => ({ acknowledge: () => {}, recheckPhoneAlerts: () => {}, savedAlertIds: () => [], trigger: () => false }),
    modelLogins: { readKeyringLogin: () => new Promise(() => {}) },
    sharedEgressAuthority: realAuthority,
  });
  testContext.after(async () => {
    await wiring.stop();
    handWss.close();
    await closeServer(handServer);
    gateway.stop();
    restoreEnv();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  const dialed = await wiring.dialHome({ name: 'stall-hand', homeUrl: `http://127.0.0.1:${handPort}`, pairingLink: `http://127.0.0.1:${handPort}/pair/tok`, isEphemeral: true });
  assert.equal(dialed.ok, true);
  const helloFrame = await gotHello;
  assert.equal(helloFrame.name, 'stall-hand');
});

test('gateway and bridge enforce strict HTTP/WS concurrency caps, WS subprotocol negotiation, malformed Upgrade cleanup, Origin stripping, 304 Not Modified, and direct-tunnel reset safety', async (testContext) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-fix2-'));
  const claudeDir = path.join(tempRoot, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-cap' } }));
  const codexDir = path.join(tempRoot, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: PLACEHOLDER_TOKEN, access_token: PLACEHOLDER_TOKEN, refresh_token: 'r' } }));

  let activeHttp = 0;
  let peakHttp = 0;
  let chosenSubprotocol: string | false = 'realtime';
  let isTokenHeld = false;
  const tokenWaiters: (() => void)[] = [];
  let activeWs = 0;
  let peakWs = 0;
  const upstreamServer = http.createServer((request, response) => {
    if (request.url === '/v1/not-modified') { response.writeHead(304, { etag: '"v1"', 'x-glimmervoid-leaked': 'nope' }).end(); return; }
    activeHttp += 1;
    peakHttp = Math.max(peakHttp, activeHttp);
    activeHttp -= 1;
    response.writeHead(200, { 'content-type': 'text/plain', 'x-glimmervoid-internal': 'hidden' }).end('ok');
  });
  const upstreamWss = new WebSocketServer({
    server: upstreamServer,
    handleProtocols: (protocols) => (chosenSubprotocol !== false && protocols.has(chosenSubprotocol) ? chosenSubprotocol : false),
  });
  upstreamWss.on('connection', (socket) => {
    activeWs += 1;
    peakWs = Math.max(peakWs, activeWs);
    socket.once('close', () => { activeWs -= 1; });
  });
  const upstreamPort = await bindEphemeralServer(upstreamServer);
  const upstream: RemoteEgressUpstream = {
    openHttpRequest: (target, headers) => http.request({ host: '127.0.0.1', port: upstreamPort, method: target.method, path: target.path, headers }),
    openWebSocket: (target, headers, protocols) => {
      const url = `ws://127.0.0.1:${upstreamPort}${target.path}`;
      return protocols && protocols.length > 0 ? new WebSocket(url, [...protocols], { headers }) : new WebSocket(url, { headers });
    },
  };

  const gateway = createRemoteEgressGateway({
    modelLogins: {
      readModelToken: async () => {
        if (isTokenHeld) await new Promise<void>((resolve) => { tokenWaiters.push(resolve); });
        return 'live-cap-token';
      },
      readKeyringLogin: async () => ({ refusal: 'none' }),
      watchLogin: () => ({ ready: Promise.resolve(), unwatch: () => {} }),
      refreshIfDue: async () => {},
    },
    isRemoteRequest: () => true, isDeviceTrusted: () => true, upstream, homeDir: tempRoot, env: {}, logger: { warn: () => {} },
  });
  const app = express();
  gateway.mountRoutes(app);
  const gwServer = http.createServer(app);
  gwServer.on('upgrade', (request, socket, head) => { gateway.handleWsUpgrade(request, socket, head); });
  const gwPort = await bindEphemeralServer(gwServer);
  const gwOrigin = `http://127.0.0.1:${gwPort}`;
  const authority = createSharedEgressBridgeAuthority();
  const resetServer = net.createServer((socket) => { socket.once('data', () => { socket.write('RAW-TUNNEL-DATA', () => { socket.resetAndDestroy(); }); }); });
  const resetPort = await new Promise<number>((resolve) => {
    resetServer.listen(0, '127.0.0.1', () => {
      const address = resetServer.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
  testContext.after(async () => {
    await authority.dispose();
    gateway.stop();
    await closeServer(gwServer);
    upstreamWss.close();
    await closeServer(upstreamServer);
    await new Promise<void>((resolve) => resetServer.close(() => resolve()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const claudeIssued = await gateway.issueGrant({ childId: 'c-cap', machineId: 'm1', deviceId: null, agent: 'claude-code', accountFolder: null, egressBaseUrl: gwOrigin });
  assert.equal(claudeIssued.ok, true);
  isTokenHeld = true;
  let burst429Count = 0;
  const burstPromises = Array.from({ length: 85 }, () => fetch(`${gwOrigin}${MACHINE_EGRESS_ROUTE}/${claudeIssued.grant.grantId}${MACHINE_EGRESS_REQUEST_SUFFIX}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${claudeIssued.grant.token}`, [REMOTE_EGRESS_WIRE_PROFILE.methodHeader]: 'POST', [REMOTE_EGRESS_WIRE_PROFILE.hostHeader]: 'api.anthropic.com', [REMOTE_EGRESS_WIRE_PROFILE.pathHeader]: '/v1/messages' },
    body: '{}',
  }).then((reply) => { if (reply.status === 429) burst429Count += 1; return reply; }));
  await waitFor(() => tokenWaiters.length === 64 && burst429Count === 21, '64 concurrent HTTP slots reserved and 21 excess rejected with 429 before releasing token reads', 5_000);
  isTokenHeld = false;
  for (const release of tokenWaiters.splice(0)) release();
  const burstReplies = await Promise.all(burstPromises);
  assert.ok(peakHttp <= 64, `expected HTTP peak <= 64, got ${peakHttp}`);
  assert.equal(burstReplies.filter((reply) => reply.status === 200).length, 64);
  assert.equal(burstReplies.filter((reply) => reply.status === 429).length, 21);

  for (let index = 0; index < 20; index += 1) {
    const key = crypto.randomBytes(16).toString('base64');
    const badUpgrade = await sendRawUpgradeAndRead(gwPort, `GET ${MACHINE_EGRESS_ROUTE}/${claudeIssued.grant.grantId}${MACHINE_EGRESS_SOCKET_SUFFIX} HTTP/1.1\r\nHost: 127.0.0.1:${gwPort}\r\nAuthorization: Bearer ${claudeIssued.grant.token}\r\n${REMOTE_EGRESS_WIRE_PROFILE.hostHeader}: api.anthropic.com\r\n${REMOTE_EGRESS_WIRE_PROFILE.pathHeader}: /v1/messages\r\nUpgrade: h2c, websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    assert.ok(badUpgrade.startsWith('HTTP/1.1 400'));
  }
  assert.equal(peakWs, 0, 'malformed Upgrade must not open upstream WS');

  const codexIssued = await gateway.issueGrant({ childId: 'c-subproto', machineId: 'm1', deviceId: null, agent: 'codex', accountFolder: null, egressBaseUrl: gwOrigin });
  assert.equal(codexIssued.ok, true);
  const codexBridge = await prepareRemoteEgressLaunch({ authority, grant: codexIssued.grant, expectedHomeOrigin: gwOrigin });
  assert.equal(codexBridge.ok, true);
  const caPem = fs.readFileSync(codexBridge.launch.spawnEnv.NODE_EXTRA_CA_CERTS ?? assert.fail('missing CA'));

  chosenSubprotocol = 'realtime';
  const echoedHead = await wsHandshakeViaProxy(codexBridge.launch.proxyUrl, 'chatgpt.com', '/backend-api/codex/responses', caPem, 'v1, realtime');
  assert.ok(echoedHead.startsWith('HTTP/1.1 101 '), echoedHead);
  assert.match(echoedHead, /Sec-WebSocket-Protocol: realtime/i);

  chosenSubprotocol = false;
  const noProtoHead = await wsHandshakeViaProxy(codexBridge.launch.proxyUrl, 'chatgpt.com', '/backend-api/codex/responses', caPem);
  assert.ok(noProtoHead.startsWith('HTTP/1.1 101 '), noProtoHead);
  assert.equal(/Sec-WebSocket-Protocol:/i.test(noProtoHead), false);

  const duplicateProtoHead = await wsHandshakeViaProxy(codexBridge.launch.proxyUrl, 'chatgpt.com', '/backend-api/codex/responses', caPem, 'dup, dup');
  assert.ok(duplicateProtoHead.startsWith('HTTP/1.1 400 '), duplicateProtoHead);

  const claudeBridge = await prepareRemoteEgressLaunch({ authority, grant: claudeIssued.grant, expectedHomeOrigin: gwOrigin });
  assert.equal(claudeBridge.ok, true);
  const stalledSockets = new Set<net.Socket>();
  const stalledWsServer = net.createServer((socket) => {
    stalledSockets.add(socket);
    socket.once('close', () => { stalledSockets.delete(socket); });
  });
  const stalledWsPort = await new Promise<number>((resolve) => {
    stalledWsServer.listen(0, '127.0.0.1', () => {
      const address = stalledWsServer.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
  testContext.after(async () => {
    for (const socket of stalledSockets) socket.destroy();
    await new Promise<void>((resolve) => stalledWsServer.close(() => resolve()));
  });
  const capBridge = await prepareRemoteEgressLaunch({
    authority,
    grant: { ...codexIssued.grant, egressBaseUrl: `http://127.0.0.1:${stalledWsPort}` },
    expectedHomeOrigin: `http://127.0.0.1:${stalledWsPort}`,
  });
  assert.equal(capBridge.ok, true);
  let rejected429Count = 0;
  const pendingBridgeHandshakes = Array.from({ length: 20 }, () => wsHandshakeViaProxy(capBridge.launch.proxyUrl, 'chatgpt.com', '/backend-api/codex/responses', caPem)
    .then((head) => { if (head.startsWith('HTTP/1.1 429')) rejected429Count += 1; return head; })
    .catch(() => 'closed'));
  await waitFor(() => rejected429Count === 4, 'bridge WS cap rejects 4 of 20 stalled upgrades with 429', 5_000);
  await capBridge.launch.close();
  await Promise.all(pendingBridgeHandshakes);
  const originReply = await httpsViaProxy({ proxyUrl: claudeBridge.launch.proxyUrl, host: 'api.anthropic.com', path: '/v1/messages', caPem, headers: { origin: 'https://api.anthropic.com' }, body: '{}' });
  assert.equal(originReply.status, 200);
  assert.equal(originReply.headers['x-glimmervoid-internal'], undefined);

  const notModifiedReply = await httpsViaProxy({ proxyUrl: claudeBridge.launch.proxyUrl, host: 'api.anthropic.com', path: '/v1/not-modified', method: 'GET', caPem });
  assert.equal(notModifiedReply.status, 304);
  assert.equal(notModifiedReply.headers['content-length'], undefined);
  assert.equal(notModifiedReply.headers['x-glimmervoid-leaked'], undefined);

  const directTunnel = await openConnectTunnel(claudeBridge.launch.proxyUrl, `127.0.0.1:${resetPort}`);
  const tunnelBytes = await new Promise<string>((resolve) => {
    let text = '';
    directTunnel.on('data', (chunk: Buffer) => { text += chunk.toString('latin1'); });
    directTunnel.on('error', () => {});
    directTunnel.once('close', () => resolve(text));
    directTunnel.write('GO');
  });
  assert.equal(tunnelBytes.includes('RAW-TUNNEL-DATA'), true);
  assert.equal(tunnelBytes.includes('502 Bad Gateway'), false);

  await codexBridge.launch.close();
  await claudeBridge.launch.close();
});

test('createMitmCA merges inherited custom CAs, boot scrubber removes orphaned egress homes, dialed hands use linkedHome origin, and shutdown awaits CA disposal', async (testContext) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-fix3-'));
  const restoreEnv = environmentRestorer('GLIMMERVOID_HOME', 'GLIMMERVOID_CONFIG', 'HOME');
  process.env.GLIMMERVOID_HOME = path.join(tempRoot, 'gv-home');
  process.env.HOME = path.join(tempRoot, 'os-home');
  fs.mkdirSync(path.join(process.env.HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(process.env.HOME, '.codex', 'config.toml'), 'model = "gpt-5"\nsecret_key = "CANARY_SECRET"\n');
  const corpCa = mintCertificateAuthority(Date.now());
  const corpCaPath = path.join(tempRoot, 'corp-ca.pem');
  fs.writeFileSync(corpCaPath, corpCa.certPem);
  const mitmCa = await createMitmCA(Date.now, { ...process.env, NODE_EXTRA_CA_CERTS: corpCaPath, SSL_CERT_FILE: corpCaPath });
  testContext.after(async () => {
    await disposeMitmCA(mitmCa);
    restoreEnv();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  assert.equal(fs.readFileSync(mitmCa.certPath, 'utf8').includes(corpCa.certPem.trim()), true);
  assert.equal(fs.readFileSync(mitmCa.trustBundlePath, 'utf8').includes(corpCa.certPem.trim()), true);

  const authority = createSharedEgressBridgeAuthority();
  const grantNoUrl: MachineEgressGrant = {
    grantId: 'dddddddddddddddddddddddddddddddd', token: 'dialed-hand-token-0123456789abcdef',
    agent: 'codex', hosts: ['chatgpt.com'],
    placeholderAuthJson: JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: PLACEHOLDER_TOKEN, access_token: PLACEHOLDER_TOKEN, refresh_token: PLACEHOLDER_TOKEN } }),
    placeholderEnv: {},
  };
  assert.equal(validateReceivedEgressGrant(grantNoUrl, 'https://alt.example.com').ok, true);
  assert.equal(validateReceivedEgressGrant(grantNoUrl, 'https://localhost:8443').ok, true);
  assert.equal(validateReceivedEgressGrant(grantNoUrl, 'http://host.docker.internal:9999').ok, true);
  assert.equal(validateReceivedEgressGrant(grantNoUrl, null).ok, false);
  assert.equal(remotePublicOriginOf({ publicHost: 'localhost:8443', allowedOrigins: ['https://localhost:8443'] }, 3001), 'https://localhost:8443');
  assert.equal(isRedirectStatus(304), false);
  assert.equal(isRedirectStatus(302), true);
  assert.equal(REMOTE_EGRESS_WIRE_PROFILE.requestMethod, 'POST');
  assert.equal(REMOTE_EGRESS_WIRE_PROFILE.headContentLengthHeader, 'x-glimmervoid-egress-head-content-length');
  assert.deepEqual(sanitizeEgressResponseHeaders({ 'x-glimmervoid-foo': 'bar', 'content-type': 'text/plain' }), { 'content-type': 'text/plain' });

  const prepared = await prepareRemoteEgressLaunch({ authority, grant: grantNoUrl, expectedHomeOrigin: 'https://localhost:8443' });
  assert.equal(prepared.ok, true);
  const codexHome = prepared.launch.spawnEnv.CODEX_HOME ?? assert.fail('missing CODEX_HOME');
  assert.ok(codexHome.startsWith(egressAgentHomesRoot(process.env, process.env.HOME)));
  const held = holdPreparedAgentHome(CODEX_HOME_PROFILE, process.env, () => '', { overrideHome: codexHome });
  assert.equal('home' in held, true);
  releaseAgentHome(codexHome);
  releaseAgentHome(codexHome);
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'leaked');
  releaseEveryUnheldAgentHomeSecrets(process.env);
  assert.equal(fs.existsSync(codexHome), false, 'boot scrubber must remove unheld crashed egress home folder');
  await prepared.launch.close();
  await authority.dispose();

  const localPort = await reserveFreePort();
  const configPath = path.join(tempRoot, 'backend-config.json');
  fs.writeFileSync(configPath, JSON.stringify({ port: localPort, projects: [], repoRoots: [] }));
  process.env.GLIMMERVOID_CONFIG = configPath;
  const server = http.createServer();
  const backend = createBackend(server, { staticDir: path.join(REPO_ROOT, 'public') });
  server.on('request', backend.app);
  await listenOnLoopback(server, localPort);
  const shutdown = backend.shutdown();
  assert.ok(shutdown.stoppers.some((entry) => entry.name === 'machines'), 'backend shutdown must await machines stopper');
  await Promise.allSettled([...shutdown.reaps, ...shutdown.stoppers.map((entry) => entry.promise)]);
  server.closeAllConnections();
  await closeServer(server);
});
