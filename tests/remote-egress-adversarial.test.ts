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
import type { ChildMachines } from '../server/machines/child-machines.ts';
import { createMachineWiring } from '../server/machines/machine-wiring.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { createRemoteEgressGateway } from '../server/sandbox/remote-egress-gateway.ts';
import type { RemoteEgressUpstream } from '../server/sandbox/remote-egress-gateway.ts';
import { createSharedEgressBridgeAuthority, prepareRemoteEgressLaunch } from '../server/sandbox/remote-egress-bridge.ts';
import { peerSupportsHomeEgress } from '../server/sandbox/core/remote-egress-core.ts';
import { createConfigStore, DEFAULT_CONFIG } from '../server/config-store.ts';
import { Session } from '../session/sessions.ts';
import { PLACEHOLDER_TOKEN } from '../session/core/agent-home-core.ts';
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
import type { HandWireFrame } from '../shared/contracts/machines.ts';
import { bindEphemeralServer, openConnectTunnel, readStreamText, SHARED_EGRESS_ORIGIN } from './helpers/egress-harness.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { git } from './helpers/git-fixture.ts';
import { closeServer } from './helpers/http-server.ts';
import { environmentRestorer } from './helpers/machine-pair.ts';
import { waitFor } from './helpers/wait-for.ts';

async function startAdversarialUpstream() {
  let httpHits = 0;
  let wsHits = 0;
  let hasClosedSseOnUpstream = false;
  const server = http.createServer((request, response) => {
    httpHits += 1;
    if (request.method === 'HEAD') { response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '4096' }).end(); return; }
    if (request.url === '/v1/sse-hang') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: chunk1\n\n');
      response.on('close', () => { hasClosedSseOnUpstream = true; });
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain' }).end(`auth=${request.headers.authorization}`);
  });
  const wsServer = new WebSocketServer({ server });
  wsServer.on('connection', (socket) => {
    wsHits += 1;
    socket.on('message', (payload) => {
      if (payload.toString('utf8') === 'close-clean') { socket.close(1000, 'done-cleanly'); return; }
      socket.send(`echo:${payload.toString('utf8')}`);
    });
  });
  const port = await bindEphemeralServer(server);
  const upstream: RemoteEgressUpstream = {
    openHttpRequest: (target, headers) => http.request({ host: '127.0.0.1', port, method: target.method, path: target.path, headers }),
    openWebSocket: (target, headers) => new WebSocket(`ws://127.0.0.1:${port}${target.path}`, { headers }),
  };
  return { upstream, httpHits: () => httpHits, wsHits: () => wsHits, sseClosed: () => hasClosedSseOnUpstream, close: async () => { wsServer.close(); await closeServer(server); } };
}

function sendRawUpgrade(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.write(rawRequest); });
    let reply = '';
    socket.on('data', (chunk: Buffer) => { reply += chunk.toString('latin1'); });
    socket.once('close', () => resolve(reply));
    socket.once('error', reject);
  });
}

function readWsCloseFrameViaProxy(proxyUrl: string, host: string, requestPath: string, caPem: Buffer): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    openConnectTunnel(proxyUrl, `${host}:443`).then((tunnel) => {
      const tlsSocket = tls.connect({ socket: tunnel, servername: host, ca: caPem });
      const wsKey = crypto.randomBytes(16).toString('base64');
      let incoming = Buffer.alloc(0);
      let isUpgraded = false;
      tlsSocket.once('secureConnect', () => {
        tlsSocket.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      tlsSocket.on('data', (chunk: Buffer) => {
        incoming = Buffer.concat([incoming, chunk]);
        if (!isUpgraded) {
          const endAt = incoming.indexOf('\r\n\r\n');
          if (endAt < 0) return;
          incoming = incoming.subarray(endAt + 4);
          isUpgraded = true;
          const payload = Buffer.from('close-clean', 'utf8');
          const mask = crypto.randomBytes(4);
          const masked = Buffer.alloc(payload.length);
          for (let index = 0; index < payload.length; index += 1) masked[index] = payload[index] ^ mask[index % 4];
          tlsSocket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
        }
        while (incoming.length >= 2) {
          const opcode = incoming[0] & 0x0f;
          const length = incoming[1] & 0x7f;
          if (incoming.length < 2 + length) return;
          const body = incoming.subarray(2, 2 + length);
          incoming = incoming.subarray(2 + length);
          if (opcode === 8 && body.length >= 2) {
            tlsSocket.destroy();
            resolve({ code: body.readUInt16BE(0), reason: body.subarray(2).toString('utf8') });
          }
        }
      });
      tlsSocket.once('error', reject);
    }, reject);
  });
}

function releaseGate(gate: { release: (() => void) | null }): void {
  const callback = gate.release;
  gate.release = null;
  if (callback !== null) callback();
}

test('gateway and bridge survive TCP RST on async WS upgrade, block TOCTOU revoke/stop races, handle HEAD/SSE-abort/WS-1000/malformed-WS/ownerLogin/symlinks', async (testContext) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-gw-adv-'));
  const realClaudeDir = path.join(tempRoot, 'real-claude');
  const linkClaudeDir = path.join(tempRoot, 'link-claude');
  fs.mkdirSync(realClaudeDir, { recursive: true });
  const realCredFile = path.join(realClaudeDir, '.credentials.json');
  fs.writeFileSync(realCredFile, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-1' } }));
  fs.symlinkSync(realClaudeDir, linkClaudeDir);
  const codexDir = path.join(tempRoot, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: PLACEHOLDER_TOKEN, access_token: PLACEHOLDER_TOKEN, refresh_token: 'r' } }));

  const upstream = await startAdversarialUpstream();
  const tokenGate: { release: (() => void) | null } = { release: null };
  let shouldDeferTokenRead = false;
  const watchGate: { release: (() => void) | null } = { release: null };
  let shouldDeferWatch = false;
  let unwatchedCount = 0;
  const watchedFiles: (string | null)[] = [];
  const gateway = createRemoteEgressGateway({
    modelLogins: {
      readModelToken: async () => {
        if (shouldDeferTokenRead) await new Promise<void>((resolve) => { tokenGate.release = resolve; });
        return 'live-adv-bearer';
      },
      readKeyringLogin: async () => ({ refusal: 'none' }),
      watchLogin: (login) => {
        watchedFiles.push(login.loginFile);
        const ready = shouldDeferWatch ? new Promise<void>((resolve) => { watchGate.release = resolve; }) : Promise.resolve();
        return { ready, unwatch: () => { unwatchedCount += 1; } };
      },
      refreshIfDue: async () => {},
    },
    isRemoteRequest: () => true,
    isDeviceTrusted: () => true,
    isOwner: (request) => request.headers['tailscale-user-login'] !== 'other@example.com',
    upstream: upstream.upstream,
    homeDir: tempRoot,
    env: { CLAUDE_CONFIG_DIR: linkClaudeDir },
    logger: { warn: () => {} },
  });
  const app = express();
  gateway.mountRoutes(app);
  const gwHttpServer = http.createServer(app);
  gwHttpServer.on('upgrade', (request, socket, head) => { gateway.handleWsUpgrade(request, socket, head); });
  const gwListenPort = await bindEphemeralServer(gwHttpServer);
  const gwHttpOrigin = `http://127.0.0.1:${gwListenPort}`;
  const authority = createSharedEgressBridgeAuthority();
  testContext.after(async () => {
    await authority.dispose();
    gateway.stop();
    await closeServer(gwHttpServer);
    await upstream.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const claudeGrant = await gateway.issueGrant({ childId: 'c1', machineId: 'm1', deviceId: null, agent: 'claude-code', accountFolder: null, egressBaseUrl: gwHttpOrigin });
  assert.equal(claudeGrant.ok, true);
  assert.equal(watchedFiles[0], fs.realpathSync(realCredFile));

  const nonOwnerHttp = await fetch(`${gwHttpOrigin}${MACHINE_EGRESS_ROUTE}/${claudeGrant.grant.grantId}${MACHINE_EGRESS_REQUEST_SUFFIX}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${claudeGrant.grant.token}`, 'tailscale-user-login': 'other@example.com', [REMOTE_EGRESS_WIRE_PROFILE.methodHeader]: 'POST', [REMOTE_EGRESS_WIRE_PROFILE.hostHeader]: 'api.anthropic.com', [REMOTE_EGRESS_WIRE_PROFILE.pathHeader]: '/v1/messages' },
  });
  assert.equal(nonOwnerHttp.status, 403);

  const malformedGatewayWs = await sendRawUpgrade(gwListenPort, `GET ${MACHINE_EGRESS_ROUTE}/${claudeGrant.grant.grantId}${MACHINE_EGRESS_SOCKET_SUFFIX} HTTP/1.1\r\nHost: 127.0.0.1:${gwListenPort}\r\nAuthorization: Bearer ${claudeGrant.grant.token}\r\n${REMOTE_EGRESS_WIRE_PROFILE.hostHeader}: api.anthropic.com\r\n${REMOTE_EGRESS_WIRE_PROFILE.pathHeader}: /v1/messages\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
  assert.ok(malformedGatewayWs.startsWith('HTTP/1.1 400'));
  assert.equal(upstream.wsHits(), 0);

  shouldDeferTokenRead = true;
  const rstClient = net.connect(gwListenPort, '127.0.0.1', () => {
    const key = crypto.randomBytes(16).toString('base64');
    rstClient.write(`GET ${MACHINE_EGRESS_ROUTE}/${claudeGrant.grant.grantId}${MACHINE_EGRESS_SOCKET_SUFFIX} HTTP/1.1\r\nHost: 127.0.0.1:${gwListenPort}\r\nAuthorization: Bearer ${claudeGrant.grant.token}\r\n${REMOTE_EGRESS_WIRE_PROFILE.hostHeader}: api.anthropic.com\r\n${REMOTE_EGRESS_WIRE_PROFILE.pathHeader}: /v1/messages\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  });
  await waitFor(() => tokenGate.release !== null, 'readModelToken awaited for RST socket', 3_000);
  rstClient.resetAndDestroy();
  shouldDeferTokenRead = false;
  releaseGate(tokenGate);

  const hitsBeforeToctou = upstream.httpHits();
  const toctouGrant = await gateway.issueGrant({ childId: 'c-toctou', machineId: 'm1', deviceId: null, agent: 'claude-code', accountFolder: null, egressBaseUrl: gwHttpOrigin });
  assert.equal(toctouGrant.ok, true);
  shouldDeferTokenRead = true;
  const pendingHttp = fetch(`${gwHttpOrigin}${MACHINE_EGRESS_ROUTE}/${toctouGrant.grant.grantId}${MACHINE_EGRESS_REQUEST_SUFFIX}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${toctouGrant.grant.token}`, [REMOTE_EGRESS_WIRE_PROFILE.methodHeader]: 'POST', [REMOTE_EGRESS_WIRE_PROFILE.hostHeader]: 'api.anthropic.com', [REMOTE_EGRESS_WIRE_PROFILE.pathHeader]: '/v1/messages' },
  });
  await waitFor(() => tokenGate.release !== null, 'readModelToken awaited for TOCTOU HTTP', 3_000);
  gateway.revokeByChild('c-toctou');
  shouldDeferTokenRead = false;
  releaseGate(tokenGate);
  assert.equal((await pendingHttp).status, 401);
  assert.equal(upstream.httpHits(), hitsBeforeToctou);

  const egressBridge = await prepareRemoteEgressLaunch({ authority, grant: claudeGrant.grant, expectedHomeOrigin: gwHttpOrigin });
  assert.equal(egressBridge.ok, true);
  const caFile = egressBridge.launch.spawnEnv.NODE_EXTRA_CA_CERTS ?? assert.fail('missing CA');
  const caPem = fs.readFileSync(caFile);
  const headDirect = await fetch(`${gwHttpOrigin}${MACHINE_EGRESS_ROUTE}/${claudeGrant.grant.grantId}${MACHINE_EGRESS_REQUEST_SUFFIX}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${claudeGrant.grant.token}`, [REMOTE_EGRESS_WIRE_PROFILE.methodHeader]: 'HEAD', [REMOTE_EGRESS_WIRE_PROFILE.hostHeader]: 'api.anthropic.com', [REMOTE_EGRESS_WIRE_PROFILE.pathHeader]: '/v1/models' },
  });
  assert.equal(headDirect.status, 200);
  assert.equal(await headDirect.text(), '');
  const headTunnel = await openConnectTunnel(egressBridge.launch.proxyUrl, 'api.anthropic.com:443');
  const headTls = tls.connect({ socket: headTunnel, servername: 'api.anthropic.com', ca: caPem });
  await new Promise<void>((resolve, reject) => { headTls.once('secureConnect', resolve); headTls.once('error', reject); });
  const headReply = await new Promise<{ status: number; length: string | undefined; body: string }>((resolve, reject) => {
    const request = http.request({ createConnection: () => headTls, host: 'api.anthropic.com', method: 'HEAD', path: '/v1/models' }, (response) => {
      readStreamText(response).then((body) => { headTls.destroy(); resolve({ status: response.statusCode ?? 0, length: response.headers['content-length'], body }); }, reject);
    });
    request.once('error', reject);
    request.end();
  });
  assert.equal(headReply.status, 200);
  assert.equal(headReply.length, '4096');
  assert.equal(headReply.body, '');

  const sseTunnel = await openConnectTunnel(egressBridge.launch.proxyUrl, 'api.anthropic.com:443');
  const sseTls = tls.connect({ socket: sseTunnel, servername: 'api.anthropic.com', ca: caPem });
  await new Promise<void>((resolve, reject) => { sseTls.once('secureConnect', resolve); sseTls.once('error', reject); });
  await new Promise<void>((resolve, reject) => {
    const request = http.request({ createConnection: () => sseTls, host: 'api.anthropic.com', method: 'POST', path: '/v1/sse-hang' }, (response) => {
      response.once('data', () => { sseTls.destroy(); sseTunnel.destroy(); resolve(); });
    });
    request.once('error', reject);
    request.end('{}');
  });
  await waitFor(() => upstream.sseClosed(), 'mid-SSE client abort cancels upstream stream', 3_000);

  const codexGrant = await gateway.issueGrant({ childId: 'c-ws', machineId: 'm1', deviceId: null, agent: 'codex', accountFolder: null, egressBaseUrl: gwHttpOrigin });
  assert.equal(codexGrant.ok, true);
  const codexBridge = await prepareRemoteEgressLaunch({ authority, grant: codexGrant.grant, expectedHomeOrigin: gwHttpOrigin });
  assert.equal(codexBridge.ok, true);
  const closeInfo = await readWsCloseFrameViaProxy(codexBridge.launch.proxyUrl, 'chatgpt.com', '/backend-api/codex/responses', caPem);
  assert.equal(closeInfo.code, 1000);
  assert.equal(closeInfo.reason, 'done-cleanly');
  await codexBridge.launch.close();
  await egressBridge.launch.close();

  shouldDeferWatch = true;
  const unwatchedBeforeStop = unwatchedCount;
  const pendingIssue = gateway.issueGrant({ childId: 'c-stop', machineId: 'm1', deviceId: null, agent: 'claude-code', accountFolder: null, egressBaseUrl: gwHttpOrigin });
  await waitFor(() => watchGate.release !== null, 'watch.ready awaited before stop', 3_000);
  gateway.stop();
  releaseGate(watchGate);
  const stoppedOutcome = await pendingIssue;
  assert.equal(stoppedOutcome.ok, false);
  assert.equal(stoppedOutcome.status, 503);
  assert.equal(gateway.activeGrantCount(), 0);
  assert.ok(unwatchedCount > unwatchedBeforeStop);
});

test('parent user_kill and placed close revoke grants immediately, protocol < 29 gates egress, and localLoginAgents reads adapter env and keyring', async (testContext) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-wire-adv-'));
  const claudeDir = path.join(tempRoot, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-placed' } }));
  const upstream = await startAdversarialUpstream();
  const gateway = createRemoteEgressGateway({
    modelLogins: { readModelToken: async () => 'tok-placed', readKeyringLogin: async () => ({ refusal: 'none' }), watchLogin: () => ({ ready: Promise.resolve(), unwatch: () => {} }), refreshIfDue: async () => {} },
    isRemoteRequest: () => true, isDeviceTrusted: () => true, upstream: upstream.upstream, homeDir: tempRoot, env: {}, logger: { warn: () => {} },
  });
  const app = express();
  gateway.mountRoutes(app);
  const gwServer = http.createServer(app);
  const gwPort = await bindEphemeralServer(gwServer);
  const gwOrigin = `http://127.0.0.1:${gwPort}`;

  const configPath = path.join(tempRoot, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ port: 4100, projects: [], repoRoots: [] }));
  const restoreEnv = environmentRestorer('GLIMMERVOID_CONFIG', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'CLAUDE_CONFIG_DIR', 'HOME');
  process.env.GLIMMERVOID_CONFIG = configPath;
  const configStore = createConfigStore();
  const events: ChildMachines['events'] = new EventEmitter();
  let peerProtocol = MACHINE_EGRESS_MIN_PROTOCOL_VERSION;
  const repoDir = path.join(tempRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(['init', '-q', repoDir]);
  git(['remote', 'add', 'origin', SHARED_EGRESS_ORIGIN], repoDir);
  const parentA = new Session({ id: 'parent-a', name: 'parent-a', path: repoDir, ptySpawn: () => fakePty() });
  const parentB = new Session({ id: 'parent-b', name: 'parent-b', path: repoDir, ptySpawn: () => fakePty() });
  const agentApi = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, agentApi: { enabled: true }, projects: [] },
    agentSessions: new Map(),
    listAllSessions: () => [parentA, parentB],
    listBoardSessions: () => [parentA, parentB],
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
        state: 'connected', reason: null, info: { protocol: peerProtocol, minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION, name: 'Hand 1', build: '0.78.1', liveSessionCount: 0, memoryAvailableMb: 2048, nextSessionWakeAt: null },
        sessions: [], isPartial: false, problem: null, failedSleep: null, localAgents: ['claude-code'], localLoginAgents: [],
      }],
      ensureUp: async () => null,
      ask: async () => ({ kind: 'answered', status: 200, reply: { ok: true } }),
      uploadBundle: async () => ({ kind: 'answered', status: 200, reply: { ok: true } }),
      replyToSession: async () => ({ kind: 'unanswered' }),
      hasHand: () => true, handDeviceIdOf: () => null, handLocalAgentsOf: () => ['claude-code'], handLocalLoginAgentsOf: () => [],
      events,
    },
    remoteEgress: gateway,
    egressBaseUrl: () => gwOrigin,
    sharedEgressAuthority: null,
    logger: { warn: () => {} },
  });

  process.env.ANTHROPIC_AUTH_TOKEN = 'test-auth-token';
  process.env.CODEX_API_KEY = 'test-codex-key';
  process.env.HOME = path.join(tempRoot, 'empty-hand-home');
  fs.mkdirSync(process.env.HOME, { recursive: true });
  delete process.env.CLAUDE_CONFIG_DIR;

  const helloServer = http.createServer();
  const helloWss = new WebSocketServer({ server: helloServer, path: MACHINE_HAND_ROUTE });
  const receivedHello = new Promise<Extract<HandWireFrame, { type: 'hello' }>>((resolve) => {
    helloWss.on('connection', (socket) => {
      socket.on('message', (rawBytes) => {
        const frame = JSON.parse(rawBytes.toString('utf8')) as HandWireFrame;
        if (frame.type === 'hello') resolve(frame);
        socket.close();
      });
    });
  });
  helloServer.on('request', (request, response) => {
    if (request.url?.startsWith('/pair/')) {
      response.writeHead(200, { 'set-cookie': 'glimmervoid_device=dev-probe.sig; Path=/; HttpOnly' }).end('ok');
      return;
    }
    if (request.url === MACHINE_INFO_ROUTE) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION,
        name: 'home', build: '0.78.1', liveSessionCount: 0, memoryAvailableMb: 2048, nextSessionWakeAt: null,
      }));
      return;
    }
    response.writeHead(404).end();
  });
  const helloPort = await bindEphemeralServer(helloServer);
  const wiring = createMachineWiring({
    configStore, build: '0.78.1', remoteListenerPort: () => null,
    remoteAuth: { isDeviceTrusted: () => true, isOwner: () => true, trustOf: () => 'remote', authenticate: () => ({ device: null }) },
    listSessions: () => [], homeChildren: () => null, pendingWakesBySession: () => [], broadcast: () => {},
    notifications: () => ({ acknowledge: () => {}, recheckPhoneAlerts: () => {}, savedAlertIds: () => [], trigger: () => false }),
    modelLogins: { readKeyringLogin: async () => ({ secret: '{"token":{"access_token":"x","expiry":"2099-01-01T00:00:00Z"},"auth_method":"consumer"}' }) },
  });

  testContext.after(async () => {
    await wiring.stop();
    helloWss.close();
    await closeServer(helloServer);
    gateway.stop();
    await closeServer(gwServer);
    await upstream.close();
    restoreEnv();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const spawnA = await agentApi.handle(parentA, 'spawn', { prompt: 'run a', machine: 'Hand 1', agent: 'claude-code' });
  assert.equal(spawnA.status, 200, JSON.stringify(spawnA.body));
  assert.equal(gateway.activeGrantCount(), 1);
  const childA = String((spawnA.body as { sessionId: string }).sessionId);
  assert.equal((await agentApi.handle(parentA, 'close', { child: childA, discard: true })).status, 200);
  assert.equal(gateway.activeGrantCount(), 0);

  const spawnB = await agentApi.handle(parentB, 'spawn', { prompt: 'run b', machine: 'Hand 1', agent: 'claude-code' });
  assert.equal(spawnB.status, 200, JSON.stringify(spawnB.body));
  assert.equal(gateway.activeGrantCount(), 1);
  parentB.emit('state-change', { event: 'user_kill' });
  assert.equal(gateway.activeGrantCount(), 0);

  assert.equal(peerSupportsHomeEgress(MACHINE_EGRESS_MIN_PROTOCOL_VERSION - 1), false);
  assert.equal(peerSupportsHomeEgress(MACHINE_EGRESS_MIN_PROTOCOL_VERSION), true);
  peerProtocol = MACHINE_EGRESS_MIN_PROTOCOL_VERSION - 1;
  const oldPeerRefused = await agentApi.handle(parentA, 'spawn', { prompt: 'old peer', machine: 'Hand 1', agent: 'claude-code', egress: 'home' });
  assert.equal(oldPeerRefused.status, 409);

  const dialed = await wiring.dialHome({ name: 'probe-hand', homeUrl: `http://127.0.0.1:${helloPort}`, pairingLink: `http://127.0.0.1:${helloPort}/pair/tok`, isEphemeral: true });
  assert.equal(dialed.ok, true);
  const helloFrame = await receivedHello;
  assert.deepEqual([...(helloFrame.localLoginAgents ?? [])].sort(), ['antigravity', 'claude-code', 'codex']);
});
