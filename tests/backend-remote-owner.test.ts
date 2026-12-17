import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import WebSocket from 'ws';

import { createBackend } from '../server/backend/backend.ts';
import { createPairingsStore } from '../server/pairings-store.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';
import { decideServeTrust } from '../server/core/tailscale-serve-core.ts';

const OWNER_LOGIN = 'owner@example.com';
const OWNER_HEADERS = { 'Tailscale-User-Login': OWNER_LOGIN };
const INTRUDER_HEADERS = { 'Tailscale-User-Login': 'intruder@example.com' };
const PAGE_ACCEPT = { Accept: 'text/html,application/xhtml+xml' };
const SERVE_WAIT_MS = 5000;

interface OwnerGatedContext {
  tmpDir: string;
  previousConfigEnv: string | undefined;
  previousPath: string | undefined;
  serveStatusPath: string;
  localServer: Server;
  remoteServer: Server;
  backend: Backend;
  remotePort: number;
}

const booted: { context: OwnerGatedContext | null } = { context: null };

function ctx(): OwnerGatedContext {
  if (!booted.context) throw new Error('the backend was never booted');
  return booted.context;
}

function remoteUrl(requestPath: string): string {
  return `http://127.0.0.1:${ctx().remotePort}${requestPath}`;
}

async function pairOwnerDevice(): Promise<string> {
  const minted = createPairingsStore({ filePath: glimmervoidStatePath('pairings.json') })
    .mintPending({ name: 'owner device' });
  assert.ok(minted, 'the store minted a pending pairing');
  const res = await fetch(remoteUrl(`/pair/${minted.token}`), { redirect: 'manual', headers: OWNER_HEADERS });
  assert.equal(res.status, 303, 'the owner redeems a fresh token');
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie, 'the redeem response mints a device cookie');
  return setCookie.split(';')[0];
}

function upgradeStatus(requestPath: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${ctx().remotePort}${requestPath}`, { headers, origin: 'https://glimmervoid.test' });
    ws.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0);
      ws.terminate();
    });
    ws.once('open', () => {
      resolve(101);
      ws.close();
    });
    ws.once('error', reject);
  });
}

test.before(async () => {
  const remotePort = await reserveFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-remote-owner-'));
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projects: [], teams: [], repoRoots: [],
    remote: {
      port: remotePort, publicHost: 'glimmervoid.test',
      allowedOrigins: ['https://glimmervoid.test'], ownerLogin: 'Owner@Example.com', trustTailscaleLogin: true,
    },
  }, null, 2), 'utf8');
  const previousConfigEnv = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  const shimDirectory = path.join(tmpDir, 'bin');
  fs.mkdirSync(shimDirectory);
  const serveStatus = { Web: { 'host.example.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${remotePort}` } } } } };
  const serveStatusPath = path.join(tmpDir, 'serve-status.json');
  fs.writeFileSync(serveStatusPath, JSON.stringify(serveStatus));
  fs.writeFileSync(path.join(shimDirectory, 'tailscale'), `#!/bin/sh\ncat ${JSON.stringify(serveStatusPath)}\n`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${shimDirectory}${path.delimiter}${previousPath ?? ''}`;

  const localServer = http.createServer();
  const backend = createBackend(localServer, { staticDir: path.join(import.meta.dirname, '..', 'public') });
  localServer.on('request', backend.app);
  await listenOnLoopback(localServer);

  const remoteServer = http.createServer();
  backend.remote.attach(remoteServer);
  await listenOnLoopback(remoteServer, remotePort);

  booted.context = { tmpDir, previousConfigEnv, previousPath, serveStatusPath, localServer, remoteServer, backend, remotePort };
});

test.after(async () => {
  if (!booted.context) return;
  const { backend, localServer, remoteServer, previousConfigEnv, previousPath, tmpDir } = booted.context;
  process.env.PATH = previousPath;
  await settleBackendShutdown(backend);
  for (const server of [localServer, remoteServer]) {
    server.closeAllConnections();
    await closeServer(server);
  }
  if (previousConfigEnv == null) delete process.env.GLIMMERVOID_CONFIG;
  if (previousConfigEnv != null) process.env.GLIMMERVOID_CONFIG = previousConfigEnv;
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('a request with no Tailscale login is refused as not the owner', async () => {
  assert.equal((await fetch(remoteUrl('/'))).status, 403);
});

test('a request from another Tailscale login is refused even on the pair route', async () => {
  assert.equal((await fetch(remoteUrl('/'), { headers: INTRUDER_HEADERS })).status, 403);
  assert.equal((await fetch(remoteUrl('/pair/some-token'), { headers: INTRUDER_HEADERS })).status, 403);
  assert.equal((await fetch(remoteUrl('/'), { headers: { ...INTRUDER_HEADERS, ...PAGE_ACCEPT }, redirect: 'manual' })).status, 403);
});

test('a non-page request from the owner still needs a paired device', async () => {
  assert.equal((await fetch(remoteUrl('/'), { headers: OWNER_HEADERS })).status, 401);
});

test('the owner with a paired device reaches the dashboard', async () => {
  const cookie = await pairOwnerDevice();
  assert.equal((await fetch(remoteUrl('/index.html'), { headers: { ...OWNER_HEADERS, Cookie: cookie } })).status, 200);
});

test('a paired device cookie presented under another Tailscale login cannot open a WebSocket', async () => {
  const cookie = await pairOwnerDevice();
  assert.equal(await upgradeStatus('/control', { ...INTRUDER_HEADERS, Cookie: cookie }), 401);
  assert.equal(await upgradeStatus('/control', { ...OWNER_HEADERS, Cookie: cookie }), 101);
});

async function pageNavigationOnceServeIsRead(): Promise<Response> {
  const deadline = Date.now() + SERVE_WAIT_MS;
  for (;;) {
    const response = await fetch(remoteUrl('/'), { headers: { ...OWNER_HEADERS, ...PAGE_ACCEPT }, redirect: 'manual' });
    if (response.status === 303 || Date.now() > deadline) return response;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('the owner opening a page behind tailscale serve is paired without a link', async () => {
  const navigation = await pageNavigationOnceServeIsRead();
  assert.equal(navigation.status, 303);
  const pairPath = navigation.headers.get('location') ?? '';
  assert.match(pairPath, /^\/pair\//);
  const redeem = await fetch(remoteUrl(pairPath), { headers: OWNER_HEADERS, redirect: 'manual' });
  const cookie = (redeem.headers.get('set-cookie') ?? '').split(';')[0];
  assert.ok(cookie, 'the redeem sets a device cookie');
  assert.equal((await fetch(remoteUrl('/index.html'), { headers: { ...OWNER_HEADERS, Cookie: cookie } })).status, 200);
});

test('a page opened right after serve turns into a TCP forward is not paired', async () => {
  assert.equal((await pageNavigationOnceServeIsRead()).status, 303);
  const tcpForward = { TCP: { 443: { TCPForward: `127.0.0.1:${ctx().remotePort}` } } };
  fs.writeFileSync(ctx().serveStatusPath, JSON.stringify(tcpForward));
  const navigation = await fetch(remoteUrl('/'), { headers: { ...OWNER_HEADERS, ...PAGE_ACCEPT }, redirect: 'manual' });
  assert.equal(navigation.status, 401);
});

test('the login is not trusted where Tailscale passes a forged header through', () => {
  const webProxy = { Web: { 'h.ts.net:443': { Handlers: { '/': { Proxy: '4100' } } } } };
  assert.equal(decideServeTrust({ serveStatus: webProxy, remotePort: 4100, bindHost: '127.0.0.1' }).isTrusted, true);
  assert.equal(decideServeTrust({ serveStatus: webProxy, remotePort: 4100, bindHost: '0.0.0.0' }).isTrusted, false);
  assert.equal(decideServeTrust({ serveStatus: { ...webProxy, Services: { 'svc:x': { TCP: { 443: { TCPForward: 'localhost:4100' } } } } }, remotePort: 4100, bindHost: '127.0.0.1' }).isTrusted, false);
  assert.equal(decideServeTrust({ serveStatus: { Foreground: { session: webProxy } }, remotePort: 4100, bindHost: '127.0.0.1' }).isTrusted, true);
  assert.equal(decideServeTrust({ serveStatus: {}, remotePort: 4100, bindHost: '127.0.0.1' }).isTrusted, false);
});
