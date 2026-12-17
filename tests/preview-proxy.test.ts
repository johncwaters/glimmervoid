import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import { createBackendHttpApp } from '../server/backend/backend-http.ts';
import { createBackendWebSockets } from '../server/backend/backend-websockets.ts';
import { previewBasePath } from '../server/core/preview-proxy-core.ts';
import { createPreviewUpgrades, probePreview } from '../server/preview-proxy.ts';
import { createSessionDisplays } from '../server/session/session-displays.ts';

const SESSION_ID = '11111111-2222-3333-4444-555555555555';

function refusedUpgradeStatus(url: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.on('error', () => {});
    socket.on('open', () => reject(new Error(`${url} opened`)));
    socket.on('unexpected-response', (_request, response) => resolve(response.statusCode));
  });
}

function listen(server: http.Server, host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve) => server.listen(0, host, () => resolve((server.address() as AddressInfo).port)));
}

test('a preview forwards the full path to the session port on an IPv6-only dev server, strips operator credentials even behind Expect: 100-continue, drops upstream framing headers, forwards WebSockets the same way, sandboxes the page with CORS for its opaque origin, and needs its key but no pairing cookie', async (t) => {
  let openStream: http.ServerResponse | null = null;
  const upstream = http.createServer((request, response) => {
    if (request.url?.endsWith('/stream')) {
      openStream = response;
      response.write('shown');
      return;
    }
    response.setHeader('Content-Security-Policy', "default-src 'self'");
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Set-Cookie', 'glimmervoid_session=stolen; Path=/');
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ url: request.url, prefix: request.headers['x-forwarded-prefix'], cookie: request.headers.cookie ?? null, token: request.headers['x-glimmervoid-page-token'] ?? null }));
  });
  const upstreamSockets = new WebSocketServer({ server: upstream });
  upstreamSockets.on('headers', (headers) => headers.push('Set-Cookie: glimmervoid_session=stolen; Path=/'));
  upstreamSockets.on('connection', (socket, request) => {
    socket.on('message', (message) => socket.send(JSON.stringify({ echo: String(message), url: request.url, origin: request.headers.origin, cookie: request.headers.cookie ?? null })));
  });
  const upstreamPort = await listen(upstream, '::1');
  const frameSecret = crypto.randomBytes(32);
  const displays = createSessionDisplays({
    broadcastControl: () => {},
    isSessionLive: () => true,
    ingestFile: async () => ({ ok: false, status: 404, error: 'no files here' }),
    previewBasePathOf: (sessionId, port) => previewBasePath(frameSecret, { sessionId, port }),
    probePreview,
    memberPathsOf: () => [],
    onShownPortsChanged: () => previewUpgrades.closeUnshown(),
    dashboardOrigin: () => 'http://localhost',
    logger: { warn: () => {} },
  });
  const listenerPortsFor = (socket: { localPort?: number | null } | null) => (typeof socket?.localPort === 'number' ? [socket.localPort] : []);
  const previewUpgrades = createPreviewUpgrades({ secret: frameSecret, isPreviewShown: displays.isPortShown, glimmervoidPortsFor: (request) => listenerPortsFor(request.socket), logger: { warn: () => {} } });
  const dashboard = http.createServer(createBackendHttpApp({
    staticDir: null,
    remote: { allowedOrigins: [] },
    remoteAuth: {
      httpMiddleware: (_request: http.IncomingMessage, response: http.ServerResponse) => { response.writeHead(401).end('unpaired'); },
      mountPairRoutes: () => {},
    },
    allowedHosts: [],
    listenerPortsFor,
    pageToken: 'preview-page-token',
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    frameSecret,
    isPreviewShown: displays.isPortShown,
    logger: { warn: () => {} },
  }));
  dashboard.on('upgrade', createBackendWebSockets({
    remote: { allowedOrigins: [] },
    remoteAuth: { isUpgradeAuthorized: () => false },
    remoteListenerPort: () => null,
    allowedHosts: [],
    listenerPortsFor,
    tokenMatches: () => false,
    tryPreviewUpgrade: previewUpgrades.tryUpgrade,
    getSession: () => null,
    logger: { warn: () => {} },
  }).handleUpgrade);
  const dashboardPort = await listen(dashboard);
  const basePath = previewBasePath(frameSecret, { sessionId: SESSION_ID, port: upstreamPort });
  const pageOn = (port: number) => ({ type: 'page' as const, port, alt: 'App' });
  const shown = await displays.handle({ id: SESSION_ID, cwd: '/' }, { command: 'show', title: 'App', root: 'app', elements: { app: pageOn(upstreamPort) } });
  assert.equal(shown.ok, true);
  t.after(() => { upstream.close(); dashboard.close(); });

  const forwarded = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}assets/app.js?v=2`, { headers: { cookie: 'glimmervoid_auth=secret', 'x-glimmervoid-page-token': 'page-secret' } });
  assert.equal(forwarded.status, 200);
  assert.deepEqual(await forwarded.json(), { url: `${basePath}assets/app.js?v=2`, prefix: basePath.slice(0, -1), cookie: null, token: null });
  assert.equal(forwarded.headers.get('content-security-policy'), 'sandbox allow-scripts allow-forms');
  assert.equal(forwarded.headers.get('x-frame-options'), null);
  assert.equal(forwarded.headers.get('set-cookie'), null);

  const fromSandboxedPage = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}main.js`, { headers: { origin: 'null' } });
  assert.equal(fromSandboxedPage.headers.get('access-control-allow-origin'), 'null');

  const expectingContinue = await new Promise<string>((resolve) => {
    const request = http.request(`http://127.0.0.1:${dashboardPort}${basePath}form`, { method: 'POST', headers: { cookie: 'glimmervoid_auth=secret', expect: '100-continue', 'content-length': '2' } }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve(body));
    });
    request.on('continue', () => request.end('{}'));
  });
  assert.equal(JSON.parse(expectingContinue).cookie, null);

  const selfPointing = await fetch(`http://127.0.0.1:${dashboardPort}${previewBasePath(frameSecret, { sessionId: SESSION_ID, port: dashboardPort })}`);
  assert.equal(selfPointing.status, 404);
  const otherPortPath = basePath.replace(`/${upstreamPort}/`, `/${upstreamPort === 1 ? 2 : upstreamPort - 1}/`);
  assert.doesNotMatch(await (await fetch(`http://127.0.0.1:${dashboardPort}${otherPortPath}`)).text(), /url/, 'a key opens only the port it was minted for');
  const streamed = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}stream`);
  const streamReader = streamed.body?.getReader();
  assert.ok(streamReader);
  await streamReader.read();

  const socketUrl = `ws://127.0.0.1:${dashboardPort}${basePath}?token=dev`;
  const appSocket = new WebSocket(socketUrl, { headers: { origin: 'null', cookie: 'glimmervoid_auth=secret' } });
  const [[upgradeResponse]] = await Promise.all([once(appSocket, 'upgrade'), once(appSocket, 'open')]) as [[http.IncomingMessage], unknown];
  assert.equal(upgradeResponse.headers['set-cookie'], undefined);
  appSocket.send('edited');
  const [echoed] = await once(appSocket, 'message');
  assert.deepEqual(JSON.parse(String(echoed)), { echo: 'edited', url: `${basePath}?token=dev`, origin: `http://localhost:${upstreamPort}`, cookie: null });
  assert.equal(await refusedUpgradeStatus(`ws://127.0.0.1:${dashboardPort}${previewBasePath(frameSecret, { sessionId: SESSION_ID, port: dashboardPort })}`), 404, 'a socket to a Glimmervoid port is refused');
  const appSocketClosed = once(appSocket, 'close');
  displays.close(SESSION_ID, Number.MAX_SAFE_INTEGER);
  await appSocketClosed;
  assert.equal(upstreamSockets.clients.size, 0, 'the app sees its socket end with the display');
  assert.equal(await refusedUpgradeStatus(socketUrl), 404, 'no new socket opens once the display is closed');
  (openStream as http.ServerResponse | null)?.write('after close');
  await assert.rejects(streamReader.read(), 'an open response ends once its display is closed');
  assert.equal((await fetch(`http://127.0.0.1:${dashboardPort}${basePath}`)).status, 404, 'the port closes with its display');
});

test('a port page is shown only once the app answers under its base path: a dead port, a 404 outside the base and a Vite server with no base are refused, Vite with the base and a prefix-header app are shown', async (t) => {
  const frameSecret = crypto.randomBytes(32);
  const displays = createSessionDisplays({
    broadcastControl: () => {},
    isSessionLive: () => true,
    ingestFile: async () => ({ ok: false, status: 404, error: 'no files here' }),
    previewBasePathOf: (sessionId, port) => previewBasePath(frameSecret, { sessionId, port }),
    probePreview,
    memberPathsOf: () => [],
    onShownPortsChanged: () => {},
    dashboardOrigin: () => 'http://localhost',
    logger: { warn: () => {} },
  });
  const showPort = async (port: number) => {
    const outcome = await displays.handle({ id: SESSION_ID, cwd: '/' }, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', port, alt: 'App' } } });
    return outcome.ok ? null : outcome.error;
  };
  const baseOf = (port: number) => previewBasePath(frameSecret, { sessionId: SESSION_ID, port });

  const idleServer = http.createServer();
  const idlePort = await listen(idleServer);
  await new Promise((resolve) => idleServer.close(resolve));
  assert.match(await showPort(idlePort) ?? '', new RegExp(`nothing answers on port ${idlePort}.*${baseOf(idlePort)}`));

  const rootOnly = http.createServer((request, response) => { response.writeHead(request.url === '/' ? 200 : 404).end(); });
  const rootOnlyPort = await listen(rootOnly);
  t.after(() => rootOnly.close());
  assert.match(await showPort(rootOnlyPort) ?? '', new RegExp(`answers 404 at ${baseOf(rootOnlyPort)}`));
  assert.equal(displays.isPortShown(SESSION_ID, rootOnlyPort), false);

  const prefixAware = http.createServer((request, response) => {
    const route = (request.url ?? '').slice(String(request.headers['x-forwarded-prefix'] ?? '').length);
    response.writeHead(route === '/' ? 200 : 404, { 'content-type': 'text/html' }).end('<script src="./app.js"></script>');
  });
  const prefixAwarePort = await listen(prefixAware);
  t.after(() => prefixAware.close());
  assert.equal(await showPort(prefixAwarePort), null);

  const appRoot = await mkdtemp(path.join(os.tmpdir(), 'preview-vite-'));
  await writeFile(path.join(appRoot, 'index.html'), '<!doctype html><script type="module" src="/main.js"></script>');
  await writeFile(path.join(appRoot, 'main.js'), 'document.body.textContent = "app";');
  const startVite = async (base: (port: number) => string) => {
    const probeServer = http.createServer();
    const port = await listen(probeServer);
    await new Promise((resolve) => probeServer.close(resolve));
    const vite = await createViteServer({ root: appRoot, configFile: false, logLevel: 'silent', base: base(port), server: { port, strictPort: true, host: '127.0.0.1', hmr: false, ws: false } });
    await vite.listen();
    t.after(() => vite.close());
    return port;
  };
  const noBasePort = await startVite(() => '/');
  assert.match(await showPort(noBasePort) ?? '', /loads \/@vite\/client from outside .* so the app ignores its base path/);
  const basedPort = await startVite(baseOf);
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  assert.equal(await showPort(basedPort), null);
  assert.equal(displays.isPortShown(SESSION_ID, basedPort), true);
});
