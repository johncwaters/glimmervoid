import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import { createRemoteEgressGateway } from '../../server/sandbox/remote-egress-gateway.ts';
import type { RemoteEgressUpstream } from '../../server/sandbox/remote-egress-gateway.ts';
import { git } from './git-fixture.ts';
import { closeServer } from './http-server.ts';

const SHARED_EGRESS_ORIGIN = 'git@github.com:example/Shared.git';

interface CapturedUpstreamRequest {
  method: string;
  targetHost: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

type UpstreamHttpMode = 'sse-ok' | 'redirect' | 'unauthorized';

interface MockUpstream {
  requests: CapturedUpstreamRequest[];
  wsHeaders: IncomingMessage['headers'][];
  setHttpMode: (mode: UpstreamHttpMode) => void;
  upstream: RemoteEgressUpstream;
  close: () => Promise<void>;
}

function readStreamText(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    stream.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.once('error', reject);
  });
}

function bindEphemeralServer(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const boundAddress = server.address();
      if (boundAddress === null || typeof boundAddress === 'string') { reject(new Error('server has no TCP port')); return; }
      resolve(boundAddress.port);
    });
  });
}

async function startMockUpstream(): Promise<MockUpstream> {
  const requests: CapturedUpstreamRequest[] = [];
  const wsHeaders: IncomingMessage['headers'][] = [];
  let httpMode: UpstreamHttpMode = 'sse-ok';
  const server = http.createServer((request, response) => {
    readStreamText(request).then((body) => {
      const targetHost = String(request.headers['x-test-target-host'] ?? '');
      requests.push({ method: request.method ?? 'GET', targetHost, path: request.url ?? '/', headers: request.headers, body });
      if (httpMode === 'redirect') { response.writeHead(302, { location: 'https://evil.example/steal-token' }).end(); return; }
      if (httpMode === 'unauthorized') { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'expired' })); return; }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': 'provider_sid=secret' });
      response.write(`data: ${JSON.stringify({ host: targetHost, path: request.url, auth: request.headers.authorization })}\n\n`);
      response.end(`data: ${JSON.stringify({ echoedBody: body })}\n\n`);
    }).catch(() => { response.writeHead(500).end(); });
  });
  const wsServer = new WebSocketServer({ server });
  wsServer.on('connection', (socket, request) => {
    wsHeaders.push(request.headers);
    socket.on('message', (payload, isBinary) => { socket.send(isBinary ? payload : `echo:${payload.toString('utf8')}`); });
  });
  const port = await bindEphemeralServer(server);
  const upstream: RemoteEgressUpstream = {
    openHttpRequest: (target, headers) => http.request({ host: '127.0.0.1', port, method: target.method, path: target.path, headers: { ...headers, 'x-test-target-host': target.host } }),
    openWebSocket: (target, headers) => new WebSocket(`ws://127.0.0.1:${port}${target.path}`, { headers: { ...headers, 'x-test-target-host': target.host } }),
  };
  return { requests, wsHeaders, setHttpMode: (mode) => { httpMode = mode; }, upstream, close: async () => { wsServer.close(); server.closeAllConnections(); await closeServer(server); } };
}

function openConnectTunnel(proxyUrl: string, authority: string): Promise<net.Socket> {
  const parsedProxy = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(parsedProxy.port), parsedProxy.hostname, () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let headerText = '';
    const onChunk = (chunk: Buffer): void => {
      headerText += chunk.toString('latin1');
      const boundary = headerText.indexOf('\r\n\r\n');
      if (boundary < 0) return;
      socket.off('data', onChunk);
      const firstLine = headerText.slice(0, headerText.indexOf('\r\n'));
      if (!firstLine.includes(' 200 ')) { socket.destroy(); reject(new Error(`CONNECT failed: ${firstLine}`)); return; }
      const leftover = headerText.slice(boundary + 4);
      if (leftover.length > 0) socket.unshift(Buffer.from(leftover, 'latin1'));
      resolve(socket);
    };
    socket.on('data', onChunk);
    socket.once('error', reject);
  });
}

async function httpsViaProxy(options: {
  proxyUrl: string;
  host: string;
  path: string;
  method?: string;
  caPem: Buffer;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
  const tunnel = await openConnectTunnel(options.proxyUrl, `${options.host}:443`);
  const tlsSocket = tls.connect({ socket: tunnel, servername: options.host, ca: options.caPem });
  await new Promise<void>((resolve, reject) => { tlsSocket.once('secureConnect', resolve); tlsSocket.once('error', reject); });
  return new Promise((resolve, reject) => {
    const request = http.request({
      createConnection: () => tlsSocket,
      host: options.host,
      method: options.method ?? 'POST',
      path: options.path,
      headers: { host: options.host, ...(options.headers ?? {}) },
    }, (response) => {
      readStreamText(response).then((body) => { tlsSocket.destroy(); resolve({ status: response.statusCode ?? 0, headers: response.headers, body }); }, reject);
    });
    request.once('error', (requestError) => { tlsSocket.destroy(); reject(requestError); });
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

function encodeMaskedWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index += 1) masked[index] = payload[index] ^ mask[index % 4];
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
}

async function openWssViaProxy(proxyUrl: string, host: string, requestPath: string, caPem: Buffer): Promise<{
  sendText: (text: string) => void;
  nextText: () => Promise<string>;
  closed: Promise<void>;
  destroy: () => void;
}> {
  const tunnel = await openConnectTunnel(proxyUrl, `${host}:443`);
  const tlsSocket = tls.connect({ socket: tunnel, servername: host, ca: caPem });
  await new Promise<void>((resolve, reject) => { tlsSocket.once('secureConnect', resolve); tlsSocket.once('error', reject); });
  const wsKey = crypto.randomBytes(16).toString('base64');
  tlsSocket.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const closed = new Promise<void>((resolve) => { tlsSocket.once('close', resolve); });
  let incomingBytes = Buffer.alloc(0);
  const waiters: Array<(text: string) => void> = [];
  const inbox: string[] = [];
  let isUpgraded = false;
  const consumeFrames = (): void => {
    while (incomingBytes.length >= 2) {
      const frameLength = incomingBytes[1] & 0x7f;
      if (incomingBytes.length < 2 + frameLength) return;
      const text = incomingBytes.subarray(2, 2 + frameLength).toString('utf8');
      incomingBytes = incomingBytes.subarray(2 + frameLength);
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(text);
      if (waiter === undefined) inbox.push(text);
    }
  };
  await new Promise<void>((resolve, reject) => {
    tlsSocket.on('data', (chunk: Buffer) => {
      incomingBytes = Buffer.concat([incomingBytes, chunk]);
      if (!isUpgraded) {
        const boundary = incomingBytes.indexOf('\r\n\r\n');
        if (boundary < 0) return;
        const headText = incomingBytes.subarray(0, boundary).toString('latin1');
        incomingBytes = incomingBytes.subarray(boundary + 4);
        if (!headText.startsWith('HTTP/1.1 101 ')) { reject(new Error(`WS upgrade failed: ${headText}`)); return; }
        isUpgraded = true;
        resolve();
      }
      consumeFrames();
    });
    tlsSocket.once('error', reject);
  });
  return {
    sendText: (text) => { tlsSocket.write(encodeMaskedWsTextFrame(text)); },
    nextText: () => (inbox.length > 0 ? Promise.resolve(inbox.shift() ?? '') : new Promise<string>((resolve) => { waiters.push(resolve); })),
    closed,
    destroy: () => { tlsSocket.destroy(); },
  };
}

function fakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.real-jwt-signature-secret`;
}

function seedHomeLoginFiles(isolatedHomeDir: string): { antigravitySecret: string } {
  const claudeDir = path.join(isolatedHomeDir, '.claude');
  const codexDir = path.join(isolatedHomeDir, '.codex');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'real-claude-token-1', refreshToken: 'real-claude-refresh-secret', expiresAt: Date.now() + 3600_000 } }));
  fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: { id_token: fakeJwt({ sub: 'user-1' }), access_token: fakeJwt({ sub: 'user-1', secret: 'real-codex-token-1' }), refresh_token: 'real-codex-refresh-secret' },
  }));
  const antigravitySecret = JSON.stringify({
    token: { access_token: 'real-ag-token-1', refresh_token: 'real-ag-refresh-secret', expiry: new Date(Date.now() + 3600_000).toISOString() },
    auth_method: 'consumer',
    id_token_email: 'operator@example.com',
  });
  return { antigravitySecret };
}

async function bootGatewayHarness(options: {
  upstream: RemoteEgressUpstream;
  isolatedHomeDir: string;
  antigravitySecret: string;
  liveTokens: Record<string, string>;
  onRefresh?: (agent: string) => void;
  isRemote?: () => boolean;
  isTrusted?: (deviceId: string) => boolean;
  now?: () => number;
}) {
  const gateway = createRemoteEgressGateway({
    modelLogins: {
      readModelToken: async (login) => options.liveTokens[login.agent] ?? null,
      readKeyringLogin: async () => ({ secret: options.antigravitySecret }),
      watchLogin: () => ({ ready: Promise.resolve(), unwatch: () => {} }),
      refreshIfDue: async (login) => { options.onRefresh?.(login.agent); },
    },
    isRemoteRequest: () => options.isRemote?.() ?? true,
    isDeviceTrusted: (deviceId) => options.isTrusted?.(deviceId) ?? true,
    upstream: options.upstream,
    homeDir: options.isolatedHomeDir,
    env: {},
    now: options.now,
    logger: { warn: () => {} },
  });
  const app = express();
  gateway.mountRoutes(app);
  const server = http.createServer(app);
  server.on('upgrade', (request, socket, head) => { gateway.handleWsUpgrade(request, socket, head); });
  const port = await bindEphemeralServer(server);
  return { gateway, origin: `http://127.0.0.1:${port}`, close: async () => { gateway.stop(); server.closeAllConnections(); await closeServer(server); } };
}

function seedSharedOrigin(homeFolder: string, projectDirs: readonly string[]): void {
  const bareDir = path.join(homeFolder, 'origin.git').replaceAll(path.sep, '/');
  const seedDir = path.join(homeFolder, 'seed');
  git(['init', '-q', '--bare', '-b', 'main', bareDir]);
  git(['init', '-q', '-b', 'main', seedDir]);
  fs.writeFileSync(path.join(seedDir, 'README.md'), 'shared\n');
  git(['add', '.'], seedDir);
  git(['commit', '-q', '-m', 'seed'], seedDir);
  git(['push', '-q', bareDir, 'main'], seedDir);
  const sshShim = path.join(homeFolder, 'ssh-to-origin.sh');
  fs.writeFileSync(sshShim, `#!/bin/sh\nfor word in "$@"; do last=$word; done\ncase "$last" in\n  git-upload-pack*) exec git-upload-pack '${bareDir}' ;;\nesac\nexit 1\n`, { mode: 0o755 });
  git(['config', '--global', 'core.sshCommand', sshShim.replaceAll(path.sep, '/')]);
  for (const projectDir of projectDirs) {
    git(['remote', 'set-url', 'origin', SHARED_EGRESS_ORIGIN], projectDir);
    git(['fetch', '-q', 'origin'], projectDir);
    git(['checkout', '-q', '-B', 'main', 'origin/main'], projectDir);
    git(['remote', 'set-head', 'origin', 'main'], projectDir);
  }
}

export {
  SHARED_EGRESS_ORIGIN,
  bindEphemeralServer,
  bootGatewayHarness,
  httpsViaProxy,
  openConnectTunnel,
  openWssViaProxy,
  readStreamText,
  seedHomeLoginFiles,
  seedSharedOrigin,
  startMockUpstream,
};
export type { MockUpstream };
