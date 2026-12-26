import './helpers/isolate-home.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';

import { createBackend } from '../server/backend/backend.ts';
import { createPairingsStore } from '../server/pairings-store.ts';
import { TRANSFER_PATH } from '../shared/contracts/transfer-messages.ts';
import { openDataRecordingSocket, openSocket, withToken } from './helpers/dashboard-ws.ts';
import { boundPort, closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';
import { LINK_DEADLINE_MS, pairPhone } from './helpers/machine-frames.ts';
import { createMachine, editConfig, endTerminalKeeper, environmentRestorer, mintPairingLink, pairingsOf, remoteUrl, runMachine, startDesktopProcess, stopDesktopProcess, storedCredentials } from './helpers/machine-pair.ts';
import type { Machine } from './helpers/machine-pair.ts';
import { waitFor } from './helpers/wait-for.ts';
import { glimmervoidHomeDir } from '../server/config-store.ts';
import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';

const SHELL_PROJECT_ID = 'home-shell';
const PREVIEW_PROJECT_ID = 'home-preview';
const PACK_PROJECT_ID = 'home-pack';
const REVOKE_DEADLINE_MS = 10_000;

interface RemoteOnContext {
  tmpDir: string;
  restoreEnvironment: () => void;
  localServer: Server;
  remoteServer: Server;
  backend: Backend;
  localPort: number;
  remotePort: number;
  remoteListeningWhenRestartRan: boolean[];
}

const booted: { context: RemoteOnContext | null } = { context: null };

function ctx(): RemoteOnContext {
  if (!booted.context) throw new Error('the backend was never booted');
  return booted.context;
}

function upgradeRequestLines(port: number, requestPath: string, extraHeaders: string[]): string {
  return [
    `GET ${requestPath} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    ...extraHeaders,
    '', '',
  ].join('\r\n');
}

function rawUpgrade(port: number, requestPath: string, extraHeaders: string[] = []): Promise<{ closed: boolean; body: string }> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(upgradeRequestLines(port, requestPath, extraHeaders));
    });
    const chunks: Buffer[] = [];
    const finish = () => resolve({ closed: socket.destroyed, body: Buffer.concat(chunks).toString() });
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('close', finish);
    socket.on('error', finish);
    setTimeout(() => { socket.destroy(); finish(); }, 2000).unref();
  });
}

function backendDestroyedUpgrade(server: Server, port: number, requestPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no upgrade event for ${requestPath}`)), 5000);
    const probe: { client: net.Socket | null } = { client: null };
    server.once('upgrade', (_req: IncomingMessage, socket: Duplex) => {
      clearTimeout(timer);
      const destroyedByBackend = socket.destroyed;
      socket.destroy();
      if (probe.client) probe.client.destroy();
      resolve(destroyedByBackend);
    });
    const client = net.connect(port, '127.0.0.1', () => {
      client.write(upgradeRequestLines(port, requestPath, []));
    });
    probe.client = client;
    client.on('error', () => {  });
  });
}

async function pairDevice(): Promise<string> {
  const { remotePort } = ctx();
  const minted = createPairingsStore({ filePath: glimmervoidStatePath('pairings.json') })
    .mintPending({ name: 'reconnect test device' });
  assert.ok(minted, 'the store minted a pending pairing');
  const res = await fetch(`http://127.0.0.1:${remotePort}/pair/${minted.token}`, { redirect: 'manual' });
  assert.equal(res.status, 303, 'a fresh token redeems');
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie, 'the redeem response mints a device cookie');
  return setCookie.split(';')[0];
}

test.before(async () => {
  const remotePort = await reserveFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-remote-on-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    projects: [{ id: SHELL_PROJECT_ID, name: 'shell', path: tmpDir, agent: 'shell' }, { id: PREVIEW_PROJECT_ID, name: 'preview', path: tmpDir, agent: 'shell' }, { id: PACK_PROJECT_ID, name: 'pack', path: tmpDir, agent: 'shell' }], teams: [], repoRoots: [],
    remote: { port: remotePort, publicHost: 'glimmervoid.test', allowedOrigins: ['https://glimmervoid.test', 'https://*.box.test'] },
  }, null, 2), 'utf8');
  const restoreEnvironment = environmentRestorer('GLIMMERVOID_CONFIG', 'HOME');
  process.env.GLIMMERVOID_CONFIG = cfgPath;
  process.env.HOME = tmpDir;

  const localServer = http.createServer();
  const remoteServer = http.createServer();
  const remoteListeningWhenRestartRan: boolean[] = [];
  const backend = createBackend(localServer, {
    staticDir: path.join(import.meta.dirname, '..', 'public'),
    onRestart: () => { remoteListeningWhenRestartRan.push(remoteServer.listening); },
  });
  localServer.on('request', backend.app);
  const localPort = await listenOnLoopback(localServer);

  backend.remote.attach(remoteServer);
  await listenOnLoopback(remoteServer, remotePort);

  booted.context = { tmpDir, restoreEnvironment, localServer, remoteServer, backend, localPort, remotePort, remoteListeningWhenRestartRan };
});

test.after(async () => {
  if (!booted.context) return;
  const { backend, localServer, remoteServer, restoreEnvironment, tmpDir } = booted.context;
  await settleBackendShutdown(backend);
  await endTerminalKeeper({ folder: path.dirname(glimmervoidStatePath('terminal-keeper')) });
  for (const server of [localServer, remoteServer]) {
    server.closeAllConnections();
    await closeServer(server);
  }
  restoreEnvironment();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('the backend reports the configured remote listener', () => {
  const { backend, remotePort, remoteServer } = ctx();
  assert.equal(backend.remote.configuredPort, remotePort);
  assert.equal(boundPort(remoteServer), remotePort, 'the second listener really took the configured port');
  assert.equal(backend.remote.publicHost, 'glimmervoid.test');
});

function localStatusWithHost(hostHeader: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: ctx().localPort, path: '/control-token', method: 'GET', headers: { Host: hostHeader },
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

test('the remote allow-list admits its hosts and a wildcard below its apex only, refusing every other Host', async () => {
  const { localPort } = ctx();
  assert.equal(await localStatusWithHost('glimmervoid.test'), 200);
  assert.equal(await localStatusWithHost(`GLIMMERVOID.test:${localPort}`), 200);
  assert.equal(await localStatusWithHost('a.box.test'), 200);
  assert.equal(await localStatusWithHost('a.b.box.test'), 200);
  assert.equal(await localStatusWithHost('box.test'), 403);
  assert.equal(await localStatusWithHost('evilbox.test'), 403);
  assert.equal(await localStatusWithHost('evil.example'), 403);
  assert.equal(await localStatusWithHost(`:${localPort}`), 403);
});

test('the local listener is untouched by remote mode', async () => {
  const res = await fetch(`http://127.0.0.1:${ctx().localPort}/definitely-not-a-route`);
  assert.equal(res.status, 404, 'no auth gate on the local listener');
});

test('the remote listener refuses an unpaired device', async () => {
  const res = await fetch(`http://127.0.0.1:${ctx().remotePort}/`);
  assert.equal(res.status, 401);
});

test('the hook ingress is refused on the remote listener before the route runs', async () => {
  const { backend, remotePort } = ctx();
  const res = await fetch(`http://127.0.0.1:${remotePort}/hook/no-such-session/Stop`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 401, 'a 404 would mean the hook route was reached');

  const local = await fetch(`${await agentIngressBase(backend)}/hook/no-such-session/Stop`, { method: 'POST', body: '{}' });
  assert.equal(local.status, 404, 'and the agent ingress listener still answers');
});

test('an unknown pairing token is refused without echoing the token back', async () => {
  const res = await fetch(`http://127.0.0.1:${ctx().remotePort}/pair/some-made-up-token`);
  assert.equal(res.status, 403, 'the pair route IS mounted (an unmounted route would 404)');
  assert.equal(res.headers.get('set-cookie'), null);
  const body = await res.text();
  assert.equal(body.includes('some-made-up-token'), false, 'a rejected token never appears in the page');
});

test('a control upgrade without a cookie is refused with a 401 status line', async () => {
  const { closed, body } = await rawUpgrade(ctx().remotePort, '/control');
  assert.equal(closed, true);
  assert.match(body, /^HTTP\/1\.1 401/, 'remote mode explains the refusal instead of a naked reset');
});

test('an upgrade for a path Glimmervoid does not own is CLOSED on the remote listener', async () => {
  const { remoteServer, remotePort } = ctx();
  const destroyed = await backendDestroyedUpgrade(remoteServer, remotePort, '/some-other-app');
  assert.equal(destroyed, true, 'nothing else listens there; leaving it open strands a pre-auth socket');
});

test('the same unknown upgrade path is closed on the local listener too when no other upgrade listener shares it', async () => {
  const { localServer, localPort } = ctx();
  const destroyed = await backendDestroyedUpgrade(localServer, localPort, '/some-other-app');
  assert.equal(destroyed, true, 'with no Vite HMR listener on the server, nothing else would answer it');
});

test('a control upgrade with a query string is refused as a control connection, not as an unknown path', async () => {
  const { closed, body } = await rawUpgrade(ctx().remotePort, '/control?since=7');
  assert.equal(closed, true);
  assert.match(body, /^HTTP\/1\.1 401/, 'the 401 status line proves the control route judged it');
});

test('a paired device may reconnect with a replay cursor on the remote listener', async () => {
  const cookie = await pairDevice();
  const ws = new WebSocket(`ws://127.0.0.1:${ctx().remotePort}/control?since=7`, {
    headers: { Cookie: cookie },
    origin: 'https://glimmervoid.test',
  });
  const first = await new Promise<{ type: string }>((resolve, reject) => {
    ws.once('message', (raw: Buffer) => resolve(JSON.parse(raw.toString())));
    ws.once('error', reject);
  });
  assert.equal(first.type, 'snapshot', 'the cursor-carrying reconnect reached the control route');
  await new Promise<void>((resolve) => { ws.once('close', () => resolve()); ws.close(); });
});

test('an unpaired device gets the home screen icons but a traversal dressed as a pair or icon path does not escape the pairing gate', async () => {
  const { localPort, remotePort } = ctx();
  const local = await fetch(`http://127.0.0.1:${localPort}/index.html`);
  assert.equal(local.status, 200, 'the dashboard asset is mounted on the shared app');

  const plain = await fetch(`http://127.0.0.1:${remotePort}/index.html`);
  assert.equal(plain.status, 401, 'the baseline: an unpaired device gets nothing');

  const favicon = await fetch(`http://127.0.0.1:${remotePort}/favicon.svg`);
  assert.equal(favicon.status, 200, 'iOS fetches home screen icons without the pairing cookie');
  for (const target of ['/app-icons/apple-touch-icon.png', '/manifest.webmanifest']) {
    const res = await fetch(`http://127.0.0.1:${remotePort}${target}`);
    assert.notEqual(res.status, 401, `${target} must pass the pairing gate`);
  }

  for (const target of ['/pair/%2e%2e/index.html', '/pair/../index.html', '/pair/%2e%2e%2findex.html', '/app-icons/%2e%2e/index.html', '/app-icons/../index.html', '/app-icons/..%5Cindex.html']) {
    const res = await fetch(`http://127.0.0.1:${remotePort}${target}`);
    assert.equal(res.status, 401, `${target} must be judged as the resource it resolves to`);
  }
});

function revokeDeviceOf(cookie: string): void {
  const deviceId = cookie.split('=')[1].split('.')[0];
  assert.deepEqual(createPairingsStore({ filePath: glimmervoidStatePath('pairings.json') }).revokeDevice(deviceId), { ok: true, reason: null });
}

async function openedFramePath(port: number, openPath: string, cookie: string | null): Promise<string> {
  const opened = await fetch(`http://127.0.0.1:${port}${openPath}`, { redirect: 'manual', headers: cookie === null ? {} : { Cookie: cookie } });
  assert.equal(opened.status, 302, `${openPath} opens`);
  return String(opened.headers.get('location'));
}

test('a board page frame opens only with the pairing cookie at an address of that device alone, which loads its files with no cookie until the device is revoked', async () => {
  const { backend, tmpDir, localPort, remotePort } = ctx();
  const pageDir = fs.mkdtempSync(path.join(tmpDir, 'page-'));
  const shotBytes = Buffer.from('shot bytes');
  fs.writeFileSync(path.join(pageDir, 'shot.png'), shotBytes);
  fs.writeFileSync(path.join(pageDir, 'look.css'), 'body{background:url(shot.png)}');
  fs.writeFileSync(path.join(pageDir, 'page.html'), '<!doctype html><link rel="stylesheet" href="look.css"><img src="shot.png">');
  const ingested = await backend.whiteboards.assets.ingestFile(path.join(pageDir, 'page.html'));
  assert.ok(ingested.ok, JSON.stringify(ingested));
  const openPath = `/frames/open/whiteboards/pages/${ingested.media.asset}/index.html?tuned=1`;
  const statusOf = async (port: number, framePath: string) => (await fetch(`http://127.0.0.1:${port}${framePath}`, { headers: { origin: 'null' } })).status;
  const shotPathOf = (pagePath: string) => pagePath.replace(/index\.html\?tuned=1$/, 'shot.png');

  assert.equal((await fetch(`http://127.0.0.1:${remotePort}${openPath}`, { redirect: 'manual' })).status, 401);
  const cookie = await pairDevice();
  const otherCookie = await pairDevice();
  const keyedPagePath = await openedFramePath(remotePort, openPath, cookie);
  const otherShotPath = shotPathOf(await openedFramePath(remotePort, openPath, otherCookie));
  const localShotPath = shotPathOf(await openedFramePath(localPort, openPath, null));
  const keyedShotPath = shotPathOf(keyedPagePath);
  assert.equal(new Set([keyedShotPath, otherShotPath, localShotPath]).size, 3, 'each paired device and the local listener get an address of their own');

  const shot = await fetch(`http://127.0.0.1:${remotePort}${keyedShotPath}`, { headers: { origin: 'null' } });
  assert.equal(shot.status, 200, 'a frame file loads with no cookie');
  assert.deepEqual(Buffer.from(await shot.arrayBuffer()), shotBytes);
  const keyedPage = await fetch(`http://127.0.0.1:${remotePort}${keyedPagePath}`);
  assert.equal(keyedPage.status, 200);
  const pageHtml = await keyedPage.text();
  const shotDataUri = `data:image/png;base64,${shotBytes.toString('base64')}`;
  assert.ok(pageHtml.includes(`<img src="${shotDataUri}">`), 'an auth proxy whose cookie a sandboxed frame cannot send must not be asked for the image');
  const stylesheetDataUri = /<link rel="stylesheet" href="data:text\/css;charset=utf-8;base64,([^"]+)">/.exec(pageHtml)?.[1];
  assert.ok(stylesheetDataUri, 'the stylesheet is inlined too');
  assert.equal(Buffer.from(stylesheetDataUri, 'base64').toString('utf8'), `body{background:url(${shotDataUri})}`);
  const wrongKeyPath = keyedShotPath.replace(/^\/frames\/[0-9a-f]{64}\//, `/frames/${'0'.repeat(64)}/`);
  assert.equal(await statusOf(remotePort, wrongKeyPath), 404);
  assert.equal(await statusOf(remotePort, `/frames/whiteboards/pages/${ingested.media.asset}/shot.png`), 404);
  const otherScopePath = keyedShotPath.replace(ingested.media.asset, 'f'.repeat(64));
  assert.equal(await statusOf(remotePort, otherScopePath), 404, 'a key opens only the frame it was minted for');
  assert.equal(await statusOf(localPort, localShotPath), 200);
  assert.equal(await statusOf(remotePort, localShotPath), 404, 'the address this machine opens for itself opens nothing for a remote device');
  assert.equal(await statusOf(localPort, keyedShotPath), 404, 'the address of a paired device opens nothing on the local listener');

  revokeDeviceOf(cookie);
  const answerOf = (framePath: string) => statusOf(remotePort, framePath).catch(() => 'cut by the revoke');
  await waitFor(async () => await answerOf(keyedShotPath) === 404, 'the address a revoked device saved stops answering', REVOKE_DEADLINE_MS);
  assert.equal(await statusOf(remotePort, keyedPagePath), 404);
  assert.equal(await statusOf(remotePort, otherShotPath), 200, 'another paired device keeps its address');
  assert.equal((await fetch(`http://127.0.0.1:${remotePort}${openPath}`, { redirect: 'manual', headers: { Cookie: cookie } })).status, 401, 'the revoked device opens no new address');
});

async function holdSockets(testContext: TestContext, port: number, sessionId: string, cookie: string | null) {
  const headers: Record<string, string> = cookie === null ? {} : { cookie };
  const origin = `http://127.0.0.1:${port}`;
  const { token } = await (await fetch(`${origin}/control-token`, { headers })).json();
  const client = { origin, token, url: (route: string) => `ws://127.0.0.1:${port}${withToken(route, token)}`, options: { origin, headers } };
  const [control, terminal, transfer] = await Promise.all([openSocket(client, '/control'), openDataRecordingSocket(client, `/terminals/${sessionId}`), openSocket(client, TRANSFER_PATH)]);
  const sockets = [control, terminal.ws, transfer];
  for (const socket of sockets) testContext.after(() => socket.terminate());
  const isEvery = (readyState: number) => sockets.every((socket) => socket.readyState === readyState);
  return {
    control,
    terminalText: () => terminal.frames.map(({ text }) => text).join(''),
    areAllOpen: () => isEvery(WebSocket.OPEN),
    areAllClosed: () => isEvery(WebSocket.CLOSED),
    openRoutes: () => ['control', 'terminal', 'transfer'].filter((_route, index) => sockets[index].readyState === WebSocket.OPEN),
    async typeSum(sum: string, expected: string): Promise<void> {
      await waitFor(async () => {
        terminal.ws.send(JSON.stringify({ type: 'input', data: `\u0015echo sum-$((${sum}))\r` }));
        await delay(200);
        return terminal.frames.some(({ text }) => text.includes(`sum-${expected}`));
      }, 'the shell of the session answers', LINK_DEADLINE_MS);
    },
  };
}

function beginUpload(testContext: TestContext, { port, sessionId, cookie, fileName, agent }: { port: number; sessionId: string; cookie: string | null; fileName: string; agent?: http.Agent }) {
  const upload = http.request({
    host: '127.0.0.1', port, path: `/upload/${sessionId}`, method: 'POST', agent,
    headers: { 'x-glimmervoid-upload-name': fileName, 'content-length': 2, ...(cookie === null ? {} : { cookie }) },
  });
  testContext.after(() => upload.destroy());
  const ending = new Promise<string>((resolve) => {
    upload.once('response', (answer) => { answer.resume(); resolve(`answered ${answer.statusCode}`); });
    upload.once('error', () => resolve('cut off'));
  });
  upload.write('a');
  return { upload, finish: () => { upload.end('b'); return ending; } };
}

async function beginUploadOnConnectionOf(testContext: TestContext, earlierCookie: string, options: Parameters<typeof beginUpload>[1]) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  testContext.after(() => agent.destroy());
  await new Promise<void>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: options.port, path: '/control-token', agent, headers: { cookie: earlierCookie } }, (answer) => { answer.resume().once('end', resolve); }).once('error', reject);
  });
  const begun = beginUpload(testContext, { ...options, agent });
  await waitFor(() => begun.upload.reusedSocket, 'the upload took over the connection an earlier request left open', LINK_DEADLINE_MS);
  return begun;
}

async function startShellSession(testContext: TestContext, localPort: number, sessionId: string): Promise<void> {
  const beforeStart = await holdSockets(testContext, localPort, sessionId, null);
  beforeStart.control.send(JSON.stringify({ type: 'start-session', id: sessionId }));
  await waitFor(() => !beforeStart.openRoutes().includes('terminal'), 'the starting session made its terminals attach again', LINK_DEADLINE_MS);
}

async function revokeClosesOnlyItsOwnSockets(testContext: TestContext, { machine, sessionId, revokedCookie, otherCookie }: { machine: Pick<Machine, 'folder' | 'localPort' | 'remotePort'>; sessionId: string; revokedCookie: string; otherCookie: string }) {
  await startShellSession(testContext, machine.localPort, sessionId);
  const revoked = await holdSockets(testContext, machine.remotePort, sessionId, revokedCookie);
  const other = await holdSockets(testContext, machine.remotePort, sessionId, otherCookie);
  const local = await holdSockets(testContext, machine.localPort, sessionId, null);
  await local.typeSum('40+1', '41');
  const uploadsDirectory = path.join(machine.folder, 'uploads', sessionId);
  const storedExtensions = () => fs.readdirSync(uploadsDirectory).map((name) => path.extname(name)).sort();
  const revokedUpload = beginUpload(testContext, { port: machine.remotePort, sessionId, cookie: revokedCookie, fileName: 'a.revoked' });
  const otherUpload = await beginUploadOnConnectionOf(testContext, revokedCookie, { port: machine.remotePort, sessionId, cookie: otherCookie, fileName: 'a.other' });
  const localUpload = beginUpload(testContext, { port: machine.localPort, sessionId, cookie: null, fileName: 'a.local' });
  await waitFor(() => fs.existsSync(uploadsDirectory) && storedExtensions().length === 3, 'all three uploads began', LINK_DEADLINE_MS);
  const deviceId = revokedCookie.split('=')[1].split('.')[0];
  const pairings = createPairingsStore({ filePath: path.join(machine.folder, 'pairings.json') });
  const linkMadeBeforeRevoke = pairings.mintPending({ name: 'made before the revoke' });
  assert.ok(linkMadeBeforeRevoke, 'the store minted a pending pairing');
  assert.deepEqual(pairings.revokeDevice(deviceId), { ok: true, reason: null });
  const lateRedeem = await fetch(`http://127.0.0.1:${machine.remotePort}/pair/${linkMadeBeforeRevoke.token}`, { redirect: 'manual' });
  assert.equal(lateRedeem.status, 403, 'a pairing link made before the revoke pairs no device after it');
  await waitFor(revoked.areAllClosed, 'the revoked device lost every socket', REVOKE_DEADLINE_MS).catch(() => assert.fail(`the revoked device still holds: ${revoked.openRoutes().join(', ')}`));
  assert.ok(other.areAllOpen() && local.areAllOpen(), 'another device and the local listener keep their sockets');
  assert.equal(await revokedUpload.finish(), 'cut off', 'an upload begun before the revoke does not finish after it');
  assert.deepEqual([await otherUpload.finish(), await localUpload.finish()], ['answered 200', 'answered 200']);
  await waitFor(() => local.terminalText().includes('.other') && local.terminalText().includes('.local'), 'the finished uploads are typed into the terminal', LINK_DEADLINE_MS);
  assert.deepEqual(storedExtensions(), ['.local', '.other'], 'the cut upload leaves no file');
  assert.equal(local.terminalText().includes('.revoked'), false, 'the cut upload types nothing');
  await local.typeSum('40+2', '42');
  const { body } = await rawUpgrade(machine.remotePort, '/control', [`Cookie: ${revokedCookie}`, `Origin: http://127.0.0.1:${machine.remotePort}`]);
  assert.match(body, /^HTTP\/1\.1 401/, 'the revoked device cannot reconnect');
  return { other, local };
}

async function startPreviewApp(testContext: TestContext) {
  const receivedPaths: string[] = [];
  const app = http.createServer((request, response) => {
    const requestPath = request.url ?? '';
    const basePath = /^\/frames\/[0-9a-f]{64}\/previews\/[^/]+\/\d+\//.exec(requestPath)?.[0] ?? '/';
    receivedPaths.push(requestPath);
    if (requestPath === `${basePath}slow`) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      const drip = setInterval(() => response.write('drip'), 50);
      response.once('close', () => clearInterval(drip));
      return;
    }
    if (requestPath.split('?')[0] === `${basePath}main.js`) {
      response.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': 'gzip' }).end(gzipSync(`import('${basePath}chunk.js')`));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><script src="${basePath}main.js"></script>`);
  });
  const sockets = new WebSocketServer({ server: app });
  const port = await listenOnLoopback(app);
  testContext.after(() => {
    sockets.close();
    app.closeAllConnections();
    app.close();
  });
  return { port, receivedPaths };
}

async function askAsAgentOf(backend: Backend, sessionId: string, verb: string, request: Record<string, unknown>): Promise<string> {
  const agentToken = backend.getSession(sessionId)?.agentToken ?? '';
  const answered = await fetch(`${await agentIngressBase(backend)}/agent/${sessionId}/${verb}`, {
    method: 'POST',
    headers: { 'x-glimmervoid-token': agentToken, authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  const reply = await answered.text();
  assert.equal(answered.status, 200, reply);
  return reply;
}

async function showPortPage(backend: Backend, sessionId: string, port: number): Promise<string> {
  const reply = await askAsAgentOf(backend, sessionId, 'display', { command: 'show', title: 'app', root: 'page', elements: { page: { type: 'page', port, alt: 'app' } } });
  return /shown under (\/frames\/[0-9a-f]{64}\/previews\/[^/]+\/\d+\/)/.exec(reply)?.[1] ?? assert.fail(reply);
}

async function holdPreview(testContext: TestContext, port: number, basePath: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${basePath}socket`, { origin: `http://127.0.0.1:${port}` });
  testContext.after(() => socket.terminate());
  await once(socket, 'open');
  const download = { isEnded: false, byteCount: 0 };
  const request = http.get({ host: '127.0.0.1', port, path: `${basePath}slow`, agent: false }, (answer) => {
    answer.on('data', (chunk: Buffer) => { download.byteCount += chunk.length; });
    answer.once('close', () => { download.isEnded = true; });
    answer.on('error', () => { download.isEnded = true; });
  });
  request.on('error', () => { download.isEnded = true; });
  testContext.after(() => request.destroy());
  await waitFor(() => download.byteCount > 0, 'the download began', LINK_DEADLINE_MS);
  return {
    isCut: () => download.isEnded && socket.readyState === WebSocket.CLOSED,
    isOpen: () => !download.isEnded && socket.readyState === WebSocket.OPEN,
  };
}

test('a port preview opens for a paired device at an address of that device alone with its page pointing back at that address, and a revoke ends the saved address, the open download and the open socket of that device only', async (testContext) => {
  const { backend, localPort, remotePort } = ctx();
  const app = await startPreviewApp(testContext);
  await startShellSession(testContext, localPort, PREVIEW_PROJECT_ID);
  const revokedCookie = await pairDevice();
  const otherCookie = await pairDevice();
  const shownPaths: string[] = [];
  const { control } = await holdSockets(testContext, remotePort, PREVIEW_PROJECT_ID, otherCookie);
  control.on('message', (frame) => shownPaths.push(.../"basePath":"([^"]+)"/.exec(String(frame))?.slice(1) ?? []));
  const appBasePath = await showPortPage(backend, PREVIEW_PROJECT_ID, app.port);
  await waitFor(() => shownPaths.length > 0, 'the dashboard of a paired device learned the shown page', LINK_DEADLINE_MS);
  const openPath = `/frames/open/previews/${PREVIEW_PROJECT_ID}/${app.port}/`;
  assert.equal(shownPaths[0], openPath, 'every connection receives the address that asks who is opening, never a key');
  const statusOf = async (port: number, framePath: string) => (await fetch(`http://127.0.0.1:${port}${framePath}`)).status;

  assert.equal((await fetch(`http://127.0.0.1:${remotePort}${openPath}`, { redirect: 'manual' })).status, 401);
  const revokedBasePath = await openedFramePath(remotePort, openPath, revokedCookie);
  const otherBasePath = await openedFramePath(remotePort, openPath, otherCookie);
  assert.equal(await openedFramePath(localPort, openPath, null), appBasePath, 'this machine opens the address the app serves');
  assert.equal(new Set([revokedBasePath, otherBasePath, appBasePath]).size, 3, 'each paired device gets an address of its own, and neither is the one the app knows');
  const page = await (await fetch(`http://127.0.0.1:${remotePort}${revokedBasePath}`)).text();
  assert.ok(page.includes(`<script src="${revokedBasePath}main.js"></script>`), page);
  const scriptAddress = `${revokedBasePath}main.js?from=${revokedBasePath}&encoded=${encodeURIComponent(revokedBasePath)}`;
  assert.equal(await (await fetch(`http://127.0.0.1:${remotePort}${scriptAddress}`)).text(), `import('${revokedBasePath}chunk.js')`, 'a file of the page points at the address of the device that opened it, even when the app compresses it');
  assert.ok(app.receivedPaths.includes(`${appBasePath}main.js?from=${appBasePath}&encoded=${encodeURIComponent(appBasePath)}`), 'an address the page passes back reaches the app as the one it serves');
  assert.ok(app.receivedPaths.every((receivedPath) => receivedPath.startsWith(appBasePath)), 'the app is asked under the one base path it serves');
  assert.equal(await statusOf(remotePort, appBasePath), 404, 'the address the app knows opens nothing for a remote device');
  assert.equal(await statusOf(localPort, revokedBasePath), 404, 'the address of a device opens nothing on this machine');
  assert.equal(await statusOf(localPort, appBasePath), 200);

  const revokedViewer = await holdPreview(testContext, remotePort, revokedBasePath);
  const otherViewer = await holdPreview(testContext, remotePort, otherBasePath);
  revokeDeviceOf(revokedCookie);
  await waitFor(revokedViewer.isCut, 'the revoked device lost its open download and its open socket', REVOKE_DEADLINE_MS);
  assert.equal(await statusOf(remotePort, revokedBasePath), 404, 'the address a revoked device saved stops answering');
  assert.match((await rawUpgrade(remotePort, `${revokedBasePath}socket`)).body, /^HTTP\/1\.1 404/, 'and opens no new socket');
  assert.ok(otherViewer.isOpen(), 'another paired device keeps its download and its socket');
  assert.equal(await statusOf(remotePort, otherBasePath), 200);
});

test('a pack preview opens for a paired device only inside a board page address of that device, for its page and its panel actions, and neither at its own address nor after a revoke', async (testContext) => {
  const { backend, tmpDir, localPort, remotePort } = ctx();
  await startShellSession(testContext, localPort, PACK_PROJECT_ID);
  fs.mkdirSync(path.join(tmpDir, 'night-pack'));
  const reply = await askAsAgentOf(backend, PACK_PROJECT_ID, 'packs', { command: 'preview', path: 'night-pack' });
  const previewId = /\/pack-previews\/([0-9a-f]{32})\//.exec(reply)?.[1] ?? assert.fail(reply);
  const ingested = await backend.whiteboards.assets.ingestFile(path.join(glimmervoidHomeDir(), 'pack-previews', previewId, 'preview.html'));
  assert.ok(ingested.ok, JSON.stringify(ingested));
  const openPath = `/frames/open/whiteboards/pages/${ingested.media.asset}/index.html`;
  const revokedCookie = await pairDevice();
  const revokedPagePath = await openedFramePath(remotePort, openPath, revokedCookie);
  const previewPathIn = (pagePath: string) => pagePath.replace(/index\.html$/, `pack-previews/${previewId}/`);
  const [revokedPreviewPath, otherPreviewPath] = [previewPathIn(revokedPagePath), previewPathIn(await openedFramePath(remotePort, openPath, await pairDevice()))];
  const actionOf = (previewPath: string) => fetch(`http://127.0.0.1:${remotePort}${previewPath}action`, { method: 'POST', headers: { Origin: 'null', 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ panel: 'none', request: {} }) });
  const statusOf = async (port: number, previewPath: string, headers: Record<string, string> = {}) => (await fetch(`http://127.0.0.1:${port}${previewPath}`, { headers })).status;

  assert.ok((await (await fetch(`http://127.0.0.1:${remotePort}${revokedPagePath}`)).text()).includes(`.src = "pack-previews/${previewId}/index.html"`), 'the card on the board reaches its preview by a path inside its own address');
  assert.match(await (await fetch(`http://127.0.0.1:${remotePort}${revokedPreviewPath}index.html`)).text(), /Pack preview: night-pack/);
  const action = await actionOf(revokedPreviewPath);
  assert.deepEqual([action.status, action.headers.get('access-control-allow-origin')], [200, 'null'], 'a panel of the sandboxed card can ask what an action would send');
  assert.equal((await fetch(`http://127.0.0.1:${remotePort}${revokedPagePath}`, { method: 'POST', body: '{}' })).status, 404, 'a board page itself takes no post');
  const ownPath = `/pack-previews/${previewId}/`;
  assert.deepEqual([await statusOf(remotePort, ownPath), await statusOf(remotePort, ownPath, { Cookie: revokedCookie }), await statusOf(localPort, ownPath)], [404, 404, 200], 'the address of the preview itself answers on this machine only');

  revokeDeviceOf(revokedCookie);
  const answerOf = (previewPath: string) => statusOf(remotePort, previewPath).catch(() => 'cut by the revoke');
  await waitFor(async () => await answerOf(`${revokedPreviewPath}index.html`) === 404, 'the preview address a revoked device saved stops answering', REVOKE_DEADLINE_MS);
  assert.equal((await actionOf(revokedPreviewPath)).status, 404, 'and takes no panel action');
  assert.equal(await statusOf(remotePort, `${otherPreviewPath}index.html`), 200, 'another paired device keeps its preview');
});

test('revoking a device closes its control, terminal and transfer sockets only, and an unreadable pairings file closes those of every device', async (testContext) => {
  const { backend, localPort, remotePort } = ctx();
  const pairingsPath = glimmervoidStatePath('pairings.json');
  const machine = { folder: path.dirname(pairingsPath), localPort, remotePort };
  const { other, local } = await revokeClosesOnlyItsOwnSockets(testContext, { machine, sessionId: SHELL_PROJECT_ID, revokedCookie: await pairDevice(), otherCookie: await pairDevice() });
  const pairedAgain = await holdSockets(testContext, remotePort, SHELL_PROJECT_ID, await pairDevice());

  const readablePairings = fs.readFileSync(pairingsPath);
  testContext.after(() => fs.writeFileSync(pairingsPath, readablePairings));
  fs.writeFileSync(pairingsPath, '{');
  await waitFor(() => other.areAllClosed() && pairedAgain.areAllClosed(), 'no device is trusted while the pairings cannot be read', REVOKE_DEADLINE_MS);
  assert.ok(local.areAllOpen());
  assert.equal(backend.getSession(SHELL_PROJECT_ID)?.hasLivePty, true);
});

test('revoking the pairing of a home on its linked machine closes the sockets that pairing holds there, and the session there keeps running', async (testContext) => {
  const { tmpDir, localPort, remotePort } = ctx();
  const home = { folder: path.dirname(glimmervoidStatePath('pairings.json')), configPath: path.join(tmpDir, 'config.json'), localPort, remotePort, relayPort: 0 };
  const node = await createMachine(fs.mkdtempSync(path.join(tmpDir, 'node-')), 'node', ['shell']);
  editConfig(node, (config) => { Object.assign(config.projects[0], { agent: 'shell' }); });
  const nodeProcess = await startDesktopProcess(node);
  testContext.after(async () => {
    await stopDesktopProcess(nodeProcess);
    await endTerminalKeeper(node);
  });
  const added = await runMachine(testContext, home, 'add', 'node', remoteUrl(node), mintPairingLink(node));
  assert.equal(added.exitCode, 0, added.output);
  testContext.after(() => runMachine(testContext, home, 'remove', 'node'));
  const phone = await pairPhone(remoteUrl(node), pairingsOf(node).mintPending({ name: 'phone' })?.token ?? '');
  const homeCookie = `glimmervoid_device=${storedCredentials(home).node.deviceCookie}`;
  await revokeClosesOnlyItsOwnSockets(testContext, { machine: node, sessionId: 'node-shell', revokedCookie: homeCookie, otherCookie: phone.cookie });
});

test('a Restart frees the remote listener port before the replacement server starts', async () => {
  const { backend, remotePort, remoteListeningWhenRestartRan } = ctx();
  await backend.requestRestart();
  assert.deepEqual(remoteListeningWhenRestartRan, [false]);
  const replacement = net.createServer();
  await listenOnLoopback(replacement, remotePort);
  await closeServer(replacement);
});
