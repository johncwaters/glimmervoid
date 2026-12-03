import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket from 'ws';

import { createBackend } from '../server/backend/backend.ts';
import { createPairingsStore } from '../server/pairings-store.ts';
import { glimmervoidHomeDir } from '../server/config-store.ts';
import { watcherLinkKeyPath } from '../server/secrets/core/secret-files-core.ts';
import { directionKey, signedHeaders } from '../cloud/link/core/link-signing-core.ts';
import { DEVICE_PAIRING_PATH } from '../shared/contracts/watcher-link.ts';
import { boundPort, closeServer, listenOnLoopback, reserveFreePort } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';
import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';

interface RemoteOnContext {
  tmpDir: string;
  prevEnv: string | undefined;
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
    projects: [], teams: [], repoRoots: [],
    remote: { port: remotePort, publicHost: 'glimmervoid.test', allowedOrigins: ['https://glimmervoid.test', 'https://*.box.test'] },
  }, null, 2), 'utf8');
  const prevEnv = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = cfgPath;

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

  booted.context = { tmpDir, prevEnv, localServer, remoteServer, backend, localPort, remotePort, remoteListeningWhenRestartRan };
});

test.after(async () => {
  if (!booted.context) return;
  const { backend, localServer, remoteServer, prevEnv, tmpDir } = booted.context;
  await settleBackendShutdown(backend);
  for (const server of [localServer, remoteServer]) {
    server.closeAllConnections();
    await closeServer(server);
  }
  if (prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
  if (prevEnv != null) process.env.GLIMMERVOID_CONFIG = prevEnv;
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

test('a doorman-signed device pairing request mints a single-use pairing link for a new device and answers paired for a paired one, and refuses an unsigned, replayed or wrongly keyed request', async () => {
  const { remotePort } = ctx();
  const linkSecret = Buffer.from(fs.readFileSync(watcherLinkKeyPath(glimmervoidHomeDir()), 'utf8').trim(), 'hex');
  const askForPairing = (presentedCookieHeader: string | null, key = directionKey(linkSecret, 'watcher-to-server'), headers?: Record<string, string>) => {
    const body = JSON.stringify({ presentedCookieHeader });
    return fetch(`http://127.0.0.1:${remotePort}${DEVICE_PAIRING_PATH}`, { method: 'POST', headers: headers ?? signedHeaders(key, { method: 'POST', path: DEVICE_PAIRING_PATH, body }, Date.now()), body });
  };

  assert.equal((await askForPairing(null, undefined, {})).status, 401);
  assert.equal((await askForPairing(null, directionKey(linkSecret, 'server-to-watcher'))).status, 401);
  const replayedHeaders = signedHeaders(directionKey(linkSecret, 'watcher-to-server'), { method: 'POST', path: DEVICE_PAIRING_PATH, body: '{"presentedCookieHeader":null}' }, Date.now());
  const minted = await askForPairing(null, undefined, replayedHeaders);
  assert.equal(minted.status, 200);
  assert.equal((await askForPairing(null, undefined, replayedHeaders)).status, 401);
  const mintedAnswer = await minted.json() as { state: string; path: string };
  assert.equal(mintedAnswer.state, 'minted');

  const redeemed = await fetch(`http://127.0.0.1:${remotePort}${mintedAnswer.path}`, { redirect: 'manual' });
  assert.equal(redeemed.status, 303);
  const deviceCookie = (redeemed.headers.get('set-cookie') ?? '').split(';')[0];
  assert.equal((await fetch(`http://127.0.0.1:${remotePort}${mintedAnswer.path}`, { redirect: 'manual' })).status, 403);
  assert.deepEqual(await (await askForPairing(`theme=dark; ${deviceCookie}`)).json(), { state: 'paired' });
  assert.equal(((await (await askForPairing('glimmervoid_device=forged.secret')).json()) as { state: string }).state, 'minted');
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

test('a board page frame opens only with the pairing cookie, then loads its files by key alone the way the local listener does', async () => {
  const { backend, tmpDir, localPort, remotePort } = ctx();
  const pageDir = fs.mkdtempSync(path.join(tmpDir, 'page-'));
  const shotBytes = Buffer.from('shot bytes');
  fs.writeFileSync(path.join(pageDir, 'shot.png'), shotBytes);
  fs.writeFileSync(path.join(pageDir, 'look.css'), 'body{background:url(shot.png)}');
  fs.writeFileSync(path.join(pageDir, 'page.html'), '<!doctype html><link rel="stylesheet" href="look.css"><img src="shot.png">');
  const ingested = await backend.whiteboards.assets.ingestFile(path.join(pageDir, 'page.html'));
  assert.ok(ingested.ok, JSON.stringify(ingested));
  const openPath = `/frames/open/whiteboards/pages/${ingested.media.asset}/index.html?tuned=1`;

  assert.equal((await fetch(`http://127.0.0.1:${remotePort}${openPath}`, { redirect: 'manual' })).status, 401);
  const cookie = await pairDevice();
  const opened = await fetch(`http://127.0.0.1:${remotePort}${openPath}`, { redirect: 'manual', headers: { Cookie: cookie } });
  assert.equal(opened.status, 302);
  const keyedPagePath = String(opened.headers.get('location'));
  const locallyOpened = await fetch(`http://127.0.0.1:${localPort}${openPath}`, { redirect: 'manual' });
  assert.equal(locallyOpened.headers.get('location'), keyedPagePath, 'both listeners hand out the same frame URL');

  const keyedShotPath = keyedPagePath.replace(/index\.html\?tuned=1$/, 'shot.png');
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
  assert.equal((await fetch(`http://127.0.0.1:${remotePort}${wrongKeyPath}`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${remotePort}/frames/whiteboards/pages/${ingested.media.asset}/shot.png`)).status, 404);
  const otherScopePath = keyedShotPath.replace(ingested.media.asset, 'f'.repeat(64));
  assert.equal((await fetch(`http://127.0.0.1:${remotePort}${otherScopePath}`)).status, 404, 'a key opens only the frame it was minted for');
});

test('a Restart frees the remote listener port before the replacement server starts', async () => {
  const { backend, remotePort, remoteListeningWhenRestartRan } = ctx();
  await backend.requestRestart();
  assert.deepEqual(remoteListeningWhenRestartRan, [false]);
  const replacement = net.createServer();
  await listenOnLoopback(replacement, remotePort);
  await closeServer(replacement);
});
