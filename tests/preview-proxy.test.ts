import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
import {
  extractPtyLoopbackPorts,
  isCwdInsideSessionRoots,
  isDescendantPid,
  isFilesystemRoot,
  parseLsofListeners,
  parseProcNetTcp,
  parseWindowsNetstatListeners,
  parseWindowsProcessRows,
  selectSessionCandidatePorts,
} from '../server/session/core/session-dev-server-core.ts';
import { discoverSessionDevServerPorts } from '../server/session/session-dev-server.ts';
import { createSessionDisplays } from '../server/session/session-displays.ts';
import { AgentDisplayRequest, DISPLAY_PICKER_MODE_MESSAGE, DISPLAY_PICKER_PICKED_MESSAGE } from '../shared/contracts/session-displays.ts';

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
    onShownPortsChanged: () => previewUpgrades.closeRefused(),
    dashboardOrigin: () => 'http://localhost',
    logger: { warn: () => {} },
  });
  const listenerPortsFor = (socket: { localPort?: number | null } | null) => (typeof socket?.localPort === 'number' ? [socket.localPort] : []);
  const previewUpgrades = createPreviewUpgrades({ secret: frameSecret, isPreviewShown: displays.isPortShown, glimmervoidPortsFor: (request) => listenerPortsFor(request.socket), viewerAuth: { remoteListenerPort: () => null, devices: null }, logger: { warn: () => {} } });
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

let testServerScriptCount = 0;

async function spawnTestHttpServer({ cwd, mode }: { cwd: string; mode: 'prefix-aware' | 'root-only' }): Promise<{ port: number; pid: number; stop: () => Promise<void> }> {
  testServerScriptCount += 1;
  const scriptPath = path.join(cwd, `test-dev-server-${testServerScriptCount}.cjs`);
  const script = [
    "const http = require('node:http');",
    `const mode = ${JSON.stringify(mode)};`,
    "const server = http.createServer((request, response) => {",
    "  if (mode === 'root-only') { response.writeHead(request.url === '/' ? 200 : 404).end(); return; }",
    "  const prefix = String(request.headers['x-forwarded-prefix'] || '');",
    "  const route = (request.url || '').slice(prefix.length);",
    "  response.writeHead(route === '/' ? 200 : 404, { 'content-type': 'text/html' }).end('<p>live</p>');",
    "});",
    "server.listen(0, '127.0.0.1', () => { process.stdout.write(String(server.address().port) + '\\n'); });",
    "process.on('SIGTERM', () => { server.close(() => process.exit(0)); });",
  ].join('\n');
  await writeFile(scriptPath, script, 'utf8');
  const child = spawn(process.execPath, [scriptPath], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const port = await new Promise<number>((resolve, reject) => {
    let buffered = '';
    const onExit = (code: number | null) => reject(new Error(`test server exited early with ${code}`));
    child.once('exit', onExit);
    child.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const newlineIndex = buffered.indexOf('\n');
      if (newlineIndex === -1) return;
      child.off('exit', onExit);
      resolve(Number(buffered.slice(0, newlineIndex).trim()));
    });
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  };
  return { port, pid: child.pid ?? 0, stop };
}

test('a Display page element omitting path and port auto-detects the session dev server, keeps the basePath probe contract, fails clearly on zero or multiple candidates, and deduplicates discovery per show', async (t) => {
  assert.equal(AgentDisplayRequest.safeParse({ command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', alt: 'App' } } }).success, true);
  const bothSet = AgentDisplayRequest.safeParse({ command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', path: 'index.html', port: 5173, alt: 'App' } } });
  assert.equal(bothSet.success, false);
  assert.match(bothSet.error.issues[0]?.message ?? '', /cannot take both path and port/);

  const worktreeDir = await mkdtemp(path.join(os.tmpdir(), 'gv-dev-server-wt-'));
  const emptyWorktreeDir = await mkdtemp(path.join(os.tmpdir(), 'gv-dev-server-empty-'));
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'gv-dev-server-outside-'));
  t.after(() => Promise.all([
    rm(worktreeDir, { recursive: true, force: true }),
    rm(emptyWorktreeDir, { recursive: true, force: true }),
    rm(outsideDir, { recursive: true, force: true }),
  ]));

  const frameSecret = crypto.randomBytes(32);
  let activeSession = { effectiveCwd: () => emptyWorktreeDir, pid: null as number | null, getOutputOffset: () => 0, getBufferSince: () => ({ data: '' }) };
  let ownPorts: number[] = [];
  const displays = createSessionDisplays({
    broadcastControl: () => {},
    isSessionLive: () => true,
    findSession: (sessionId) => (sessionId === SESSION_ID ? activeSession : null),
    glimmervoidPorts: () => ownPorts,
    ingestFile: async () => ({ ok: false, status: 404, error: 'no files here' }),
    previewBasePathOf: (sessionId, port) => previewBasePath(frameSecret, { sessionId, port }),
    probePreview,
    memberPathsOf: () => [],
    onShownPortsChanged: () => {},
    dashboardOrigin: () => 'http://localhost',
    logger: { warn: () => {} },
  });

  const noneOutcome = await displays.handle({ id: SESSION_ID, cwd: emptyWorktreeDir }, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', alt: 'App' } } });
  assert.equal(noneOutcome.ok, false);
  assert.equal(noneOutcome.status, 409);
  assert.match(noneOutcome.error, /pass port explicitly/);

  const firstServer = await spawnTestHttpServer({ cwd: worktreeDir, mode: 'prefix-aware' });
  t.after(() => firstServer.stop());
  activeSession = { effectiveCwd: () => worktreeDir, pid: null, getOutputOffset: () => 0, getBufferSince: () => ({ data: '' }) };

  const shownOutcome = await displays.handle({ id: SESSION_ID, cwd: worktreeDir }, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', alt: 'App' } } });
  assert.equal(shownOutcome.ok, true);
  assert.equal(displays.isPortShown(SESSION_ID, firstServer.port), true);
  assert.match(shownOutcome.reply.note, new RegExp(`port ${firstServer.port} is shown under ${previewBasePath(frameSecret, { sessionId: SESSION_ID, port: firstServer.port })}`));

  ownPorts = [firstServer.port];
  const excludedOwnPortOutcome = await displays.handle({ id: SESSION_ID, cwd: worktreeDir }, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', alt: 'App' } } });
  assert.equal(excludedOwnPortOutcome.ok, false);
  assert.equal(excludedOwnPortOutcome.status, 409);
  ownPorts = [];

  const secondServer = await spawnTestHttpServer({ cwd: worktreeDir, mode: 'root-only' });
  t.after(() => secondServer.stop());
  const multiOutcome = await displays.handle({ id: SESSION_ID, cwd: worktreeDir }, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', alt: 'App' } } });
  assert.equal(multiOutcome.ok, false);
  assert.equal(multiOutcome.status, 409);
  const sortedPorts = [firstServer.port, secondServer.port].sort((leftPort, rightPort) => leftPort - rightPort);
  assert.match(multiOutcome.error, new RegExp(`found multiple listening ports.*${sortedPorts.join(', ')}.*pass port explicitly`));

  await firstServer.stop();
  const baseHintOutcome = await displays.handle({ id: SESSION_ID, cwd: worktreeDir }, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', alt: 'App' } } });
  assert.equal(baseHintOutcome.ok, false);
  assert.equal(baseHintOutcome.status, 409);
  assert.match(baseHintOutcome.error, new RegExp(`port ${secondServer.port} answers 404 at ${previewBasePath(frameSecret, { sessionId: SESSION_ID, port: secondServer.port })}`));
  await secondServer.stop();

  testServerScriptCount += 1;
  const childScriptPath = path.join(outsideDir, `test-child-dev-${testServerScriptCount}.cjs`);
  const agentScriptPath = path.join(worktreeDir, `test-agent-cli-${testServerScriptCount}.cjs`);
  await writeFile(childScriptPath, [
    "const http = require('node:http');",
    "const server = http.createServer((request, response) => {",
    "  const prefix = String(request.headers['x-forwarded-prefix'] || '');",
    "  const route = (request.url || '').slice(prefix.length);",
    "  response.writeHead(route === '/' ? 200 : 404, { 'content-type': 'text/html' }).end('<p>child-live</p>');",
    "});",
    "server.listen(0, '127.0.0.1', () => { process.stdout.write(String(server.address().port) + '\\n'); });",
    "process.on('SIGTERM', () => { server.close(() => process.exit(0)); });",
  ].join('\n'), 'utf8');
  await writeFile(agentScriptPath, [
    "const http = require('node:http');",
    "const { spawn } = require('node:child_process');",
    `const child = spawn(process.execPath, [${JSON.stringify(childScriptPath)}], { cwd: ${JSON.stringify(outsideDir)}, stdio: ['ignore', 'pipe', 'pipe'] });`,
    "const internal = http.createServer((_req, res) => { res.writeHead(400).end('agent internal'); });",
    "let agentPort = 0; let childPort = 0; let buf = '';",
    "const maybeReport = () => { if (agentPort && childPort) process.stdout.write(JSON.stringify({ agentPort, childPort }) + '\\n'); };",
    "internal.listen(0, '127.0.0.1', () => { agentPort = internal.address().port; maybeReport(); });",
    "child.stdout.on('data', (chunk) => { buf += chunk.toString('utf8'); const nl = buf.indexOf('\\n'); if (nl !== -1 && !childPort) { childPort = Number(buf.slice(0, nl).trim()); maybeReport(); } });",
    "process.stdin.on('data', (chunk) => { if (String(chunk).includes('stop-child')) child.kill('SIGTERM'); });",
    "process.on('SIGTERM', () => { child.kill('SIGTERM'); internal.close(() => process.exit(0)); });",
  ].join('\n'), 'utf8');
  const agent = spawn(process.execPath, [agentScriptPath], { cwd: worktreeDir, stdio: ['pipe', 'pipe', 'pipe'] });
  const agentPorts = await new Promise<{ agentPort: number; childPort: number }>((resolve, reject) => {
    let buffered = '';
    const onExit = (code: number | null) => reject(new Error(`agent harness exited early with ${code}`));
    agent.once('exit', onExit);
    agent.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const newlineIndex = buffered.indexOf('\n');
      if (newlineIndex === -1) return;
      agent.off('exit', onExit);
      resolve(JSON.parse(buffered.slice(0, newlineIndex)) as { agentPort: number; childPort: number });
    });
  });
  const stopAgent = async () => {
    if (agent.exitCode !== null || agent.signalCode !== null) return;
    const exited = once(agent, 'exit');
    agent.kill('SIGTERM');
    await exited;
  };
  t.after(stopAgent);
  activeSession = {
    effectiveCwd: () => worktreeDir,
    pid: agent.pid ?? null,
    getOutputOffset: () => 0,
    getBufferSince: () => ({ data: `http://127.0.0.1:${agentPorts.agentPort}/` }),
  };
  const agentWithChildOutcome = await displays.handle({ id: SESSION_ID, cwd: worktreeDir }, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', alt: 'App' } } });
  assert.equal(agentWithChildOutcome.ok, true, 'child dev server is shown while session.pid internal socket is excluded');
  assert.equal(displays.isPortShown(SESSION_ID, agentPorts.childPort), true);
  assert.equal(displays.isPortShown(SESSION_ID, agentPorts.agentPort), false);
  agent.stdin.write('stop-child\n');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const agentAloneOutcome = await displays.handle({ id: SESSION_ID, cwd: worktreeDir }, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', alt: 'App' } } });
  assert.equal(agentAloneOutcome.ok, false, 'session.pid internal socket alone never passes auto-detection');
  assert.equal(agentAloneOutcome.status, 409);
  assert.match(agentAloneOutcome.error, /pass port explicitly/);
  await stopAgent();

  const outsideServer = await spawnTestHttpServer({ cwd: outsideDir, mode: 'prefix-aware' });
  t.after(() => outsideServer.stop());

  const foreignPtyRejected = await discoverSessionDevServerPorts({
    cwd: emptyWorktreeDir,
    sessionPid: null,
    ptyOutput: `\x1b[32mLocal: http://127.0.0.1:${outsideServer.port}/\x1b[0m\n`,
    excludedPorts: [],
    logger: { warn: () => {} },
  });
  assert.deepEqual(foreignPtyRejected, [], 'a PTY mention of another directory process does not steal its port');

  let fakeNowCalls = 0;
  const timedOutPtyRejected = await discoverSessionDevServerPorts({
    cwd: emptyWorktreeDir,
    sessionPid: null,
    ptyOutput: `http://127.0.0.1:${outsideServer.port}/`,
    excludedPorts: [],
    logger: { warn: () => {} },
    now: () => {
      fakeNowCalls += 1;
      return fakeNowCalls === 1 ? 1000 : 10_000;
    },
  });
  assert.deepEqual(timedOutPtyRejected, [], 'a timed-out Linux scan fails closed instead of accepting an unresolved own-UID PTY port');
  await outsideServer.stop();

  let scanCalls = 0;
  const dedupServer = await spawnTestHttpServer({ cwd: worktreeDir, mode: 'prefix-aware' });
  t.after(() => dedupServer.stop());
  const dedupDisplays = createSessionDisplays({
    broadcastControl: () => {},
    isSessionLive: () => true,
    findSession: () => {
      scanCalls += 1;
      return { effectiveCwd: () => worktreeDir, pid: null, getOutputOffset: () => 0, getBufferSince: () => ({ data: '' }) };
    },
    ingestFile: async () => ({ ok: false, status: 404, error: 'no files here' }),
    previewBasePathOf: (sessionId, port) => previewBasePath(frameSecret, { sessionId, port }),
    probePreview,
    memberPathsOf: () => [],
    onShownPortsChanged: () => {},
    dashboardOrigin: () => 'http://localhost',
    logger: { warn: () => {} },
  });
  const twoPagesOutcome = await dedupDisplays.handle(
    { id: SESSION_ID, cwd: worktreeDir },
    {
      command: 'show',
      title: 'Two',
      root: 'main',
      elements: {
        main: { type: 'stack', children: ['first', 'second'] },
        first: { type: 'page', alt: 'First' },
        second: { type: 'page', alt: 'Second' },
      },
    },
  );
  assert.equal(twoPagesOutcome.ok, true);
  assert.equal(scanCalls, 1);
  await dedupServer.stop();
});

test('cross-platform listening socket parsers, PTY URL extraction, and attribution rules handle Linux IPv4/IPv6, macOS lsof, Windows netstat/CimInstance, and container PTY fallback', () => {
  const proc4 = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0',
    '   1: 0200007F:1436 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12346 1 0',
    '   2: 6C686264:1437 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12347 1 0',
    '   3: 00000000:0BB8 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 12348 1 0',
  ].join('\n');
  assert.deepEqual(parseProcNetTcp(proc4, { isIpv6: false, isLittleEndian: true }), [{ port: 5173, inode: '12345', uid: 1000 }]);

  const proc6 = [
    '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1 0',
    '   1: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 556 1 0',
    '   2: 0000000000000000FFFF00000200007F:1F91 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 557 1 0',
  ].join('\n');
  assert.deepEqual(parseProcNetTcp(proc6, { isIpv6: true, isLittleEndian: true }), [
    { port: 5173, inode: '555', uid: 1000 },
    { port: 8080, inode: '556', uid: 0 },
  ]);

  const lsofSample = ['p420', 'f21', 'n127.0.0.1:5173', 'n127.0.0.2:5175', 'n192.168.1.9:5174', 'n[::1]:5173', 'p421', 'n*:4321'].join('\n');
  assert.deepEqual(parseLsofListeners(lsofSample), [
    { port: 5173, pid: 420 },
    { port: 5173, pid: 420 },
    { port: 4321, pid: 421 },
  ]);

  const netstatSample = [
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       2001',
    '  TCP    127.0.0.2:5175         0.0.0.0:0              LISTENING       2004',
    '  TCP    [::1]:4321             [::]:0                 LISTENING       2002',
    '  TCP    192.168.1.5:9000       0.0.0.0:0              LISTENING       2003',
    '  TCP    127.0.0.1:5173         127.0.0.1:55555        ESTABLISHED     2001',
  ].join('\r\n');
  assert.deepEqual(parseWindowsNetstatListeners(netstatSample), [
    { port: 5173, pid: 2001 },
    { port: 4321, pid: 2002 },
  ]);

  const winRows = parseWindowsProcessRows(JSON.stringify({ ProcessId: 2001, ParentProcessId: 1000, CommandLine: 'node "C:\\Projects\\wt-a\\node_modules\\.bin\\vite"' }));
  assert.deepEqual(winRows, [{ pid: 2001, ppid: 1000, commandLine: 'node "C:\\Projects\\wt-a\\node_modules\\.bin\\vite"' }]);

  assert.deepEqual(
    extractPtyLoopbackPorts('\x1b[1mLocal:\x1b[0m http://localhost:5173/ and http://0.0.0.0:4321/app and http://127.0.0.2:9998/ and https://localhost:8443/ and http://example.com:9000/'),
    [5173, 4321],
  );
  const adversarialOsc = '\x1b]'.repeat(65536) + ' http://localhost:5173/';
  const adversarialClosers = `http://a${')'.repeat(65536)} http://127.0.0.1:4321/`;
  const startedMs = performance.now();
  assert.deepEqual(extractPtyLoopbackPorts(adversarialOsc), [5173]);
  assert.deepEqual(extractPtyLoopbackPorts(adversarialClosers), [4321]);
  assert.ok(performance.now() - startedMs < 200, 'extractPtyLoopbackPorts stays linear on adversarial 128 KB PTY input');

  assert.equal(isDescendantPid(30, 10, new Map([[30, 20], [20, 10], [10, 1]]), [99]), true);
  assert.equal(isDescendantPid(10, 10, new Map([[10, 1]]), [99]), false, 'sessionPid itself is not treated as a descendant');
  assert.equal(isDescendantPid(30, 10, new Map([[30, 99], [99, 10]]), [99]), false);
  assert.equal(isFilesystemRoot('/'), true);
  assert.equal(isFilesystemRoot('C:\\'), true);
  assert.equal(isCwdInsideSessionRoots('C:\\Projects\\wt-a\\web', ['C:\\Projects\\wt-a'], true), true);

  assert.deepEqual(
    selectSessionCandidatePorts({
      listeners: [
        { port: 3000, pid: 99, cwd: '/repo/wt-a', commandLine: null, isDescendantOfSession: false, isOpaqueForeignListener: false },
        { port: 35353, pid: 10, cwd: '/repo/wt-a', commandLine: null, isDescendantOfSession: false, isOpaqueForeignListener: false },
        { port: 8080, pid: null, cwd: null, commandLine: null, isDescendantOfSession: false, isOpaqueForeignListener: true },
        { port: 8081, pid: null, cwd: null, commandLine: null, isDescendantOfSession: false, isOpaqueForeignListener: false },
        { port: 4000, pid: 500, cwd: '/repo/wt-b', commandLine: null, isDescendantOfSession: false, isOpaqueForeignListener: false },
      ],
      ptyPorts: [8080, 8081, 4000, 9999, 3000, 35353],
      sessionRoots: ['/repo/wt-a'],
      excludedPorts: [3000],
      excludedPids: [99, 10],
      isWindows: false,
    }),
    [8080],
    'opaque root/container listener matched via PTY URL is kept while unresolved same-UID 8081, dead port 9999, other repo 4000, Glimmervoid 3000, and session.pid 35353 are excluded',
  );

  assert.deepEqual(
    selectSessionCandidatePorts({
      listeners: [
        { port: 5173, pid: 2001, cwd: null, commandLine: 'node "C:\\Projects\\wt-a\\vite.js"', isDescendantOfSession: false, isOpaqueForeignListener: false },
        { port: 5174, pid: 2002, cwd: null, commandLine: 'node "C:\\Projects\\wt-a2\\vite.js"', isDescendantOfSession: false, isOpaqueForeignListener: false },
        { port: 5175, pid: 2003, cwd: null, commandLine: 'node "C:\\Projects\\wt-b\\vite.js"', isDescendantOfSession: false, isOpaqueForeignListener: false },
        { port: 8080, pid: 4, cwd: null, commandLine: '', isDescendantOfSession: false, isOpaqueForeignListener: true },
      ],
      ptyPorts: [5175, 8080],
      sessionRoots: ['C:\\Projects\\wt-a'],
      excludedPorts: [],
      excludedPids: [99],
      isWindows: true,
    }),
    [5173, 8080],
    'Windows PTY fallback rejects sibling worktree wt-b while allowing opaque empty-CommandLine container proxy 8080',
  );
});

const FIXED_UPSTREAM_REPLIES: { suffix: string; status: number; headers: http.OutgoingHttpHeaders; body?: string }[] = [
  { suffix: '/empty', status: 204, headers: {} },
  { suffix: '/reset', status: 205, headers: { 'content-type': 'text/html; charset=utf-8' } },
  { suffix: '/partial', status: 206, headers: { 'content-type': 'text/html; charset=utf-8', 'content-range': 'bytes 0-5/10' }, body: '<html>' },
  { suffix: '/gzip', status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' }, body: 'raw-compressed-bytes' },
  { suffix: '/missing', status: 404, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<!doctype html><p>not found</p>' },
  { suffix: '/fragment', status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<p class="frag-p">fragment body</p>' },
];

async function assertFragmentsPassThrough(fragmentUrl: string): Promise<void> {
  const fetchedByPage = { accept: '*/*', 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' };
  assert.equal(await (await fetch(fragmentUrl, { headers: fetchedByPage })).text(), '<p class="frag-p">fragment body</p>', 'HTML fetched by the page itself arrives untouched');
  assert.equal(await (await fetch(fragmentUrl, { method: 'POST', headers: fetchedByPage })).text(), '<p class="frag-p">fragment body</p>', 'HTML posted for by the page itself arrives untouched');
  const frameNavigation = await fetch(fragmentUrl, { headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' } });
  assert.ok((await frameNavigation.text()).includes(DISPLAY_PICKER_MODE_MESSAGE), 'a frame navigation still receives the picker');
}

test('preview-proxy strips accept-encoding on GET and POST HTML requests, streams prelude-injected HTML without breaking trailers or embedded </body> strings, and passes HEAD, 204, 205, 206, and encoded responses untouched', async (t) => {
  const seenAcceptEncodings: (string | undefined)[] = [];
  let openHtmlStream: http.ServerResponse | null = null;
  const upstream = http.createServer((request, response) => {
    seenAcceptEncodings.push(request.headers['accept-encoding']);
    const fixedReply = FIXED_UPSTREAM_REPLIES.find((reply) => request.url?.endsWith(reply.suffix));
    if (fixedReply) {
      response.writeHead(fixedReply.status, fixedReply.headers).end(fixedReply.body);
      return;
    }
    if (request.url?.endsWith('/trailer')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', trailer: 'Server-Timing', connection: 'keep-alive, x-upstream-hop', 'x-upstream-hop': 'strip-me' });
      response.write('<!doctype html><html><body><p>with trailer</p></body></html>');
      response.addTrailers({ 'Server-Timing': 'app;dur=1' });
      response.end();
      return;
    }
    if (request.url?.endsWith('/stream-html')) {
      openHtmlStream = response;
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.write('<!doctype html><html><body><div id="first">chunk-1</div>');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', etag: '"v1"' });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    response.end('<!doctype html><html><body><p>Cafe \u00e9\u00e8</p><script>self.__next_f = "</body>";</script><!-- </body> --><button id="go">Go</button></body></html>');
  });
  const upstreamPort = await listen(upstream);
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
  const dashboard = http.createServer(createBackendHttpApp({
    staticDir: null,
    remote: { allowedOrigins: [] },
    remoteAuth: {
      httpMiddleware: (_request, response) => { response.writeHead(401).end('unpaired'); },
      mountPairRoutes: () => {},
    },
    allowedHosts: [],
    listenerPortsFor: (socket) => (typeof socket?.localPort === 'number' ? [socket.localPort] : []),
    pageToken: 'preview-inject-token',
    hookRouter: { handle: () => ({ status: 200, reason: 'ok' }) },
    getSession: () => null,
    getUsage: () => ({ ingestStatusline: () => {} }),
    frameSecret,
    isPreviewShown: displays.isPortShown,
    logger: { warn: () => {} },
  }));
  const dashboardPort = await listen(dashboard);
  const basePath = previewBasePath(frameSecret, { sessionId: SESSION_ID, port: upstreamPort });
  const shown = await displays.handle({ id: SESSION_ID, cwd: '/' }, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', port: upstreamPort, alt: 'App' } } });
  assert.equal(shown.ok, true);
  t.after(() => { upstream.close(); dashboard.close(); });

  const htmlResponse = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}`, { headers: { accept: 'text/html', 'accept-encoding': 'gzip, br' } });
  assert.equal(htmlResponse.status, 200);
  assert.equal(htmlResponse.headers.get('etag'), null, 'stale etag is stripped after injection');
  assert.equal(htmlResponse.headers.get('cache-control'), 'no-store', 'injected HTML is never reused across picker versions');
  assert.equal(htmlResponse.headers.get('content-security-policy'), 'sandbox allow-scripts allow-forms');
  const htmlBody = await htmlResponse.text();
  assert.ok(htmlBody.startsWith('<!doctype html><script>'), 'picker script injects immediately after doctype prelude');
  assert.ok(htmlBody.includes('Cafe \u00e9\u00e8'), 'multi-byte UTF-8 HTML stays intact');
  assert.ok(htmlBody.includes('<script>self.__next_f = "</body>";</script>'), 'script literals containing </body> are never split');
  assert.ok(htmlBody.includes(DISPLAY_PICKER_MODE_MESSAGE), 'proxied HTML receives picker mode listener');
  assert.ok(htmlBody.includes(DISPLAY_PICKER_PICKED_MESSAGE), 'proxied HTML receives picker picked event');
  assert.equal(seenAcceptEncodings.at(-1), undefined, 'accept-encoding stripped on HTML-accepting GET');
  assert.ok(htmlBody.includes("'SharedWorker'"), 'a previewed page loses the SharedWorker its sandbox refuses, so a dev client polls on the main thread');

  const missingResponse = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}missing`, { headers: { accept: 'text/html' } });
  assert.equal(missingResponse.status, 404);
  const missingBody = await missingResponse.text();
  assert.ok(missingBody.startsWith("<!doctype html><script>") && missingBody.includes("'SharedWorker'") && missingBody.endsWith('<p>not found</p>'), 'an HTML error page of the app loses SharedWorker too');
  assert.equal(missingBody.includes(DISPLAY_PICKER_MODE_MESSAGE), false, 'only a 200 page takes the element picker');

  const postResponse = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}submit`, { method: 'POST', headers: { accept: 'text/html', 'accept-encoding': 'gzip, br' }, body: 'ok=1' });
  assert.equal(postResponse.status, 200);
  assert.equal(seenAcceptEncodings.at(-1), undefined, 'accept-encoding stripped on HTML-accepting POST');
  assert.ok((await postResponse.text()).includes(DISPLAY_PICKER_MODE_MESSAGE), 'HTML POST response receives picker script');

  await assertFragmentsPassThrough(`http://127.0.0.1:${dashboardPort}${basePath}fragment`);

  const streamedResponse = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}stream-html`);
  assert.equal(streamedResponse.status, 200);
  const reader = streamedResponse.body?.getReader();
  assert.ok(reader);
  let streamedPrefix = '';
  const decoder = new TextDecoder();
  while (!streamedPrefix.includes('chunk-1')) {
    const { done, value } = await reader.read();
    assert.equal(done, false, 'first chunk arrives before upstream EOF');
    streamedPrefix += decoder.decode(value, { stream: true });
  }
  assert.ok(streamedPrefix.includes(DISPLAY_PICKER_MODE_MESSAGE), 'streaming SSR HTML flushes injected picker script before upstream EOF');
  (openHtmlStream as http.ServerResponse | null)?.end('<div id="second">chunk-2</div></body></html>');
  let streamedRest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    streamedRest += decoder.decode(value, { stream: true });
  }
  assert.ok(streamedRest.includes('chunk-2'), 'remaining streamed chunks follow cleanly');

  const trailerResponse = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}trailer`);
  assert.equal(trailerResponse.status, 200);
  assert.equal(trailerResponse.headers.get('trailer'), null, 'hop-by-hop trailer header is stripped');
  assert.equal(trailerResponse.headers.get('x-upstream-hop'), null, 'Connection-nominated hop-by-hop header is stripped');
  assert.ok((await trailerResponse.text()).includes(DISPLAY_PICKER_MODE_MESSAGE));

  const headResponse = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}`, { method: 'HEAD' });
  assert.equal(headResponse.status, 200);
  assert.equal(await headResponse.text(), '');

  const noContentResponse = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}empty`);
  assert.equal(noContentResponse.status, 204);

  const resetResponse = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}reset`);
  assert.equal(resetResponse.status, 205);
  assert.equal(await resetResponse.text(), '');

  const partialResponse = await fetch(`http://127.0.0.1:${dashboardPort}${basePath}partial`);
  assert.equal(partialResponse.status, 206);
  assert.equal(await partialResponse.text(), '<html>');

  const gzipResponse = await new Promise<{ status: number; encoding: string | undefined; body: string }>((resolve) => {
    http.get(`http://127.0.0.1:${dashboardPort}${basePath}gzip`, (upstreamReply) => {
      const chunks: Buffer[] = [];
      upstreamReply.on('data', (chunk: Buffer) => chunks.push(chunk));
      upstreamReply.on('end', () => resolve({ status: upstreamReply.statusCode ?? 0, encoding: upstreamReply.headers['content-encoding'], body: Buffer.concat(chunks).toString('utf8') }));
    });
  });
  assert.equal(gzipResponse.status, 200);
  assert.equal(gzipResponse.encoding, 'gzip');
  assert.equal(gzipResponse.body, 'raw-compressed-bytes');
});
