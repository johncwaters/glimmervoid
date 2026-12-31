import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

import type { RemoteEgressGateway } from '../server/sandbox/remote-egress-gateway.ts';
import { createSharedEgressBridgeAuthority, prepareRemoteEgressLaunch } from '../server/sandbox/remote-egress-bridge.ts';
import type { SharedEgressAuthority } from '../server/sandbox/remote-egress-bridge.ts';
import { PLACEHOLDER_TOKEN } from '../session/core/agent-home-core.ts';
import { MACHINE_EGRESS_REQUEST_SUFFIX, MACHINE_EGRESS_ROUTE, MACHINE_EGRESS_SOCKET_SUFFIX, REMOTE_EGRESS_WIRE_PROFILE } from '../shared/contracts/machines.ts';
import type { MachineEgressGrant } from '../shared/contracts/machines.ts';
import {
  bindEphemeralServer,
  bootGatewayHarness,
  httpsViaProxy,
  openConnectTunnel,
  openWssViaProxy,
  readStreamText,
  seedHomeLoginFiles,
  startMockUpstream,
} from './helpers/egress-harness.ts';
import type { MockUpstream } from './helpers/egress-harness.ts';
import { closeServer } from './helpers/http-server.ts';

async function verifyClaudeAgentEgress(gateway: RemoteEgressGateway, authority: SharedEgressAuthority, origin: string, mockUpstream: MockUpstream): Promise<{ caPath: string; caPem: Buffer; close: () => Promise<void> }> {
  const issued = await gateway.issueGrant({ childId: 'child-claude', machineId: 'hand-1', deviceId: 'dev-1', agent: 'claude-code', accountFolder: null, egressBaseUrl: origin });
  assert.equal(issued.ok, true);
  assert.equal(issued.grant.placeholderAuthJson, null);
  assert.deepEqual(issued.grant.placeholderEnv, { CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN });
  assert.equal(JSON.stringify(issued.grant).includes('real-claude'), false);
  const bridge = await prepareRemoteEgressLaunch({ authority, grant: issued.grant, expectedHomeOrigin: origin });
  assert.equal(bridge.ok, true);
  const caPath = bridge.launch.spawnEnv.NODE_EXTRA_CA_CERTS ?? assert.fail('missing NODE_EXTRA_CA_CERTS');
  const caPem = fs.readFileSync(caPath);
  const response = await httpsViaProxy({
    proxyUrl: bridge.launch.proxyUrl, host: 'api.anthropic.com', path: '/v1/messages', caPem,
    headers: { authorization: 'Bearer attacker-spoof', 'x-api-key': 'spoof-key', cookie: 'sid=spoof', 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9', 'x-glimmervoid-egress-host': 'evil.example' },
    body: '{"model":"claude-sonnet"}',
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.ok(response.body.includes('Bearer real-claude-token-1'));
  assert.ok(response.body.includes('claude-sonnet'));
  const captured = mockUpstream.requests[0];
  assert.equal(captured.headers['x-api-key'], undefined);
  assert.equal(captured.headers.cookie, undefined);
  assert.equal(captured.headers['cf-connecting-ip'], undefined);
  assert.equal(captured.headers['x-forwarded-for'], undefined);
  return { caPath, caPem, close: bridge.launch.close };
}

async function verifyCodexAgentEgress(gateway: RemoteEgressGateway, authority: SharedEgressAuthority, origin: string, sharedCa: { caPath: string; caPem: Buffer }, mockUpstream: MockUpstream): Promise<void> {
  const issued = await gateway.issueGrant({ childId: 'child-codex', machineId: 'hand-1', deviceId: 'dev-1', agent: 'codex', accountFolder: null, egressBaseUrl: origin });
  assert.equal(issued.ok, true);
  assert.equal(JSON.stringify(issued.grant).includes('real-codex'), false);
  const bridge = await prepareRemoteEgressLaunch({ authority, grant: issued.grant, expectedHomeOrigin: origin });
  assert.equal(bridge.ok, true);
  assert.equal(bridge.launch.spawnEnv.NODE_EXTRA_CA_CERTS, sharedCa.caPath);
  const codexHomeFolder = bridge.launch.spawnEnv.CODEX_HOME ?? assert.fail('missing CODEX_HOME');
  const codexAuthFile = path.join(codexHomeFolder, 'auth.json');
  assert.equal(fs.statSync(codexAuthFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(codexAuthFile, 'utf8').includes('real-codex'), false);
  const httpReply = await httpsViaProxy({ proxyUrl: bridge.launch.proxyUrl, host: 'chatgpt.com', path: '/backend-api/codex/responses', caPem: sharedCa.caPem, body: '{"ping":1}' });
  assert.equal(httpReply.status, 200);
  assert.ok(httpReply.body.includes('Bearer real-codex-token-1'));
  const codexSocket = await openWssViaProxy(bridge.launch.proxyUrl, 'chatgpt.com', '/backend-api/codex/responses', sharedCa.caPem);
  codexSocket.sendText('hello-codex');
  assert.equal(await codexSocket.nextText(), 'echo:hello-codex');
  assert.equal(mockUpstream.wsHeaders[0].authorization, 'Bearer real-codex-token-1');
  gateway.revokeByChild('child-codex');
  await codexSocket.closed;
  const revokedReply = await httpsViaProxy({ proxyUrl: bridge.launch.proxyUrl, host: 'chatgpt.com', path: '/backend-api/codex/responses', caPem: sharedCa.caPem, body: '{}' });
  assert.equal(revokedReply.status, 401);
  await bridge.launch.close();
  assert.equal(fs.existsSync(codexHomeFolder), false);
}

async function verifyAntigravityAgentEgress(gateway: RemoteEgressGateway, authority: SharedEgressAuthority, origin: string, caPem: Buffer): Promise<void> {
  const issued = await gateway.issueGrant({ childId: 'child-ag', machineId: 'hand-1', deviceId: 'dev-1', agent: 'antigravity', accountFolder: null, egressBaseUrl: origin });
  assert.equal(issued.ok, true);
  assert.equal(JSON.stringify(issued.grant).includes('real-ag'), false);
  const bridge = await prepareRemoteEgressLaunch({ authority, grant: issued.grant, expectedHomeOrigin: origin });
  assert.equal(bridge.ok, true);
  const antigravityHome = bridge.launch.spawnEnv.HOME ?? assert.fail('missing HOME');
  const tokenFile = path.join(antigravityHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(tokenFile, 'utf8').includes('real-ag'), false);
  const modelReply = await httpsViaProxy({ proxyUrl: bridge.launch.proxyUrl, host: 'cloudcode-pa.googleapis.com', path: '/v1internal:generateContent', caPem, body: '{}' });
  assert.equal(modelReply.status, 200);
  assert.ok(modelReply.body.includes('Bearer real-ag-token-1'));
  const userinfoReply = await httpsViaProxy({ proxyUrl: bridge.launch.proxyUrl, host: 'www.googleapis.com', path: '/oauth2/v3/userinfo', method: 'GET', caPem });
  assert.equal(userinfoReply.status, 200);
  const driveRefused = await httpsViaProxy({ proxyUrl: bridge.launch.proxyUrl, host: 'www.googleapis.com', path: '/drive/v3/files', method: 'GET', caPem });
  assert.equal(driveRefused.status, 403);
  const traversalRefused = await httpsViaProxy({ proxyUrl: bridge.launch.proxyUrl, host: 'www.googleapis.com', path: '/oauth2/../drive/v3/files', method: 'GET', caPem });
  assert.equal(traversalRefused.status, 403);
  await bridge.launch.close();
}

test('home egress proxies Claude SSE, Codex HTTPS+WS with live revoke, and Antigravity path allowlist via shared O(1) CA', async (testContext) => {
  const isolatedHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-home-'));
  const { antigravitySecret } = seedHomeLoginFiles(isolatedHomeDir);
  const mockUpstream = await startMockUpstream();
  const liveTokens: Record<string, string> = { 'claude-code': 'real-claude-token-1', codex: 'real-codex-token-1', antigravity: 'real-ag-token-1' };
  const harness = await bootGatewayHarness({ upstream: mockUpstream.upstream, isolatedHomeDir, antigravitySecret, liveTokens });
  const authority = createSharedEgressBridgeAuthority();
  testContext.after(async () => {
    await authority.dispose();
    await harness.close();
    await mockUpstream.close();
    fs.rmSync(isolatedHomeDir, { recursive: true, force: true });
  });
  const claude = await verifyClaudeAgentEgress(harness.gateway, authority, harness.origin, mockUpstream);
  await verifyCodexAgentEgress(harness.gateway, authority, harness.origin, { caPath: claude.caPath, caPem: claude.caPem }, mockUpstream);
  await verifyAntigravityAgentEgress(harness.gateway, authority, harness.origin, claude.caPem);
  await claude.close();
});

function expectWsOriginRefused(wsUrl: string, token: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const socket = new WebSocket(wsUrl, {
      origin: 'https://evil.example',
      headers: { authorization: `Bearer ${token}`, [REMOTE_EGRESS_WIRE_PROFILE.hostHeader]: 'api.anthropic.com', [REMOTE_EGRESS_WIRE_PROFILE.pathHeader]: '/v1/messages' },
    });
    socket.on('unexpected-response', (_upgradeRequest, upgradeResponse) => { upgradeResponse.resume(); resolve(upgradeResponse.statusCode ?? 0); });
    socket.on('error', () => {});
    socket.on('open', () => { socket.terminate(); reject(new Error('WS should have been refused')); });
  });
}

test('home egress gateway refuses redirects, non-model hosts, browser origins, non-remote listeners, expired TTL, and revoked devices, and refreshes on 401', async (testContext) => {
  const isolatedHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-egress-adv-'));
  const { antigravitySecret } = seedHomeLoginFiles(isolatedHomeDir);
  const mockUpstream = await startMockUpstream();
  const liveTokens: Record<string, string> = { 'claude-code': 'live-token-v1' };
  let nowMs = 1_700_000_000_000;
  let isRemote = true;
  let isTrusted = true;
  let refreshCount = 0;
  const harness = await bootGatewayHarness({
    upstream: mockUpstream.upstream, isolatedHomeDir, antigravitySecret, liveTokens,
    onRefresh: () => { refreshCount += 1; liveTokens['claude-code'] = 'live-token-v2'; },
    isRemote: () => isRemote,
    isTrusted: () => isTrusted,
    now: () => nowMs,
  });
  testContext.after(async () => { await harness.close(); await mockUpstream.close(); fs.rmSync(isolatedHomeDir, { recursive: true, force: true }); });

  const issued = await harness.gateway.issueGrant({ childId: 'child-adv', machineId: 'hand-adv', deviceId: 'dev-adv', agent: 'claude-code', accountFolder: null, egressBaseUrl: harness.origin, ttlMs: 5_000 });
  assert.equal(issued.ok, true);
  const callGateway = (extraHeaders: Record<string, string>, token = issued.grant.token, grantId = issued.grant.grantId) => fetch(`${harness.origin}${MACHINE_EGRESS_ROUTE}/${grantId}${MACHINE_EGRESS_REQUEST_SUFFIX}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, [REMOTE_EGRESS_WIRE_PROFILE.methodHeader]: 'POST', [REMOTE_EGRESS_WIRE_PROFILE.hostHeader]: 'api.anthropic.com', [REMOTE_EGRESS_WIRE_PROFILE.pathHeader]: '/v1/messages', ...extraHeaders },
    body: '{}',
  });

  mockUpstream.setHttpMode('redirect');
  const redirectReply = await callGateway({});
  assert.equal(redirectReply.status, 502);
  assert.equal(redirectReply.headers.get('location'), null);
  assert.equal((await redirectReply.text()).includes('live-token'), false);

  mockUpstream.setHttpMode('unauthorized');
  assert.equal((await callGateway({})).status, 401);
  assert.equal(refreshCount, 1);
  mockUpstream.setHttpMode('sse-ok');
  const refreshedReply = await callGateway({});
  assert.equal(refreshedReply.status, 200);
  assert.ok((await refreshedReply.text()).includes('Bearer live-token-v2'));

  for (const forbiddenHost of ['github.com', 'api.github.com', '127.0.0.1', '169.254.169.254', 'chatgpt.com', 'api.anthropic.com:443', 'api.anthropic.com@evil.com']) {
    assert.equal((await callGateway({ [REMOTE_EGRESS_WIRE_PROFILE.hostHeader]: forbiddenHost })).status, 403, `expected 403 for ${forbiddenHost}`);
  }
  assert.equal((await callGateway({ origin: 'https://evil.example' })).status, 403);
  assert.equal((await callGateway({}, 'wrong-token-value')).status, 401);
  isRemote = false;
  assert.equal((await callGateway({})).status, 404);
  isRemote = true;
  assert.equal(await expectWsOriginRefused(`${harness.origin.replace('http', 'ws')}${MACHINE_EGRESS_ROUTE}/${issued.grant.grantId}${MACHINE_EGRESS_SOCKET_SUFFIX}`, issued.grant.token), 401);

  isTrusted = false;
  assert.equal((await callGateway({})).status, 403);
  assert.equal(harness.gateway.activeGrantCount(), 0);
  isTrusted = true;
  const expiring = await harness.gateway.issueGrant({ childId: 'child-ttl', machineId: 'hand-adv', deviceId: 'dev-adv', agent: 'claude-code', accountFolder: null, egressBaseUrl: harness.origin, ttlMs: 2_000 });
  assert.equal(expiring.ok, true);
  nowMs += 3_000;
  assert.equal((await callGateway({}, expiring.grant.token, expiring.grant.grantId)).status, 401);
});

test('remote bridge tunnels non-model hosts directly and rejects forged grants', async (testContext) => {
  const authority = createSharedEgressBridgeAuthority();
  const directServer = http.createServer((_directRequest, directResponse) => { directResponse.writeHead(200, { 'content-type': 'text/plain' }).end('direct-ok'); });
  const directPort = await bindEphemeralServer(directServer);
  testContext.after(async () => { await authority.dispose(); await closeServer(directServer); });

  const baseGrant: MachineEgressGrant = {
    grantId: '0123456789abcdef0123456789abcdef',
    token: 'abcdefghijklmnopqrstuvwxyz0123456789',
    agent: 'claude-code',
    egressBaseUrl: 'https://home.example.ts.net',
    hosts: ['api.anthropic.com'],
    placeholderAuthJson: null,
    placeholderEnv: { CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN },
  };
  assert.equal((await prepareRemoteEgressLaunch({ authority, grant: { ...baseGrant, egressBaseUrl: 'https://attacker.example' }, expectedHomeOrigin: 'https://home.example.ts.net' })).ok, false);
  assert.equal((await prepareRemoteEgressLaunch({ authority, grant: { ...baseGrant, hosts: ['github.com'] }, expectedHomeOrigin: 'https://home.example.ts.net' })).ok, false);
  assert.equal((await prepareRemoteEgressLaunch({ authority, grant: { ...baseGrant, egressBaseUrl: 'https://home.example.ts.net/extra' }, expectedHomeOrigin: 'https://home.example.ts.net' })).ok, false);
  assert.equal((await prepareRemoteEgressLaunch({ authority, grant: { ...baseGrant, placeholderAuthJson: '{"key":1}' }, expectedHomeOrigin: 'https://home.example.ts.net' })).ok, false);

  const valid = await prepareRemoteEgressLaunch({ authority, grant: baseGrant, expectedHomeOrigin: 'https://home.example.ts.net' });
  assert.equal(valid.ok, true);
  testContext.after(() => valid.launch.close());
  const tunnel = await openConnectTunnel(valid.launch.proxyUrl, `127.0.0.1:${directPort}`);
  const directText = await new Promise<string>((resolve, reject) => {
    const directRequest = http.request({ createConnection: () => tunnel, host: '127.0.0.1', port: directPort, path: '/health' }, (directResponse) => {
      readStreamText(directResponse).then((body) => { tunnel.destroy(); resolve(body); }, reject);
    });
    directRequest.once('error', (requestError) => { tunnel.destroy(); reject(requestError); });
    directRequest.end();
  });
  assert.equal(directText, 'direct-ok');
});
