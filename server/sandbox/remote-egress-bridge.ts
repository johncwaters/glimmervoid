import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { WebSocket, WebSocketServer } from 'ws';

import { getAdapter, listAgentIds } from '../../session/adapters/index.ts';
import { egressAgentHomesRoot, holdAgentHome, releaseAgentHome } from '../../session/agent-home.ts';
import { MACHINE_EGRESS_REQUEST_SUFFIX, MACHINE_EGRESS_ROUTE, MACHINE_EGRESS_SOCKET_SUFFIX, REMOTE_EGRESS_WIRE_PROFILE } from '../../shared/contracts/machines.ts';
import type { MachineEgressGrant } from '../../shared/contracts/machines.ts';
import { isSecretEnvName } from '../../shared/secret-patterns.ts';
import { errorMessage } from '../../shared/text.ts';
import { writeTextAtomic } from '../json-file.ts';
import { ANTIGRAVITY_TOKEN_FILE_SEGMENTS } from './core/keyring-login-core.ts';
import {
  isValidWsUpgradeHeaders, normalizedWsClose, parseConnectAuthority, parseNumericContentLength,
  parseWsSubprotocols, sanitizeEgressResponseHeaders, validateReceivedEgressGrant,
} from './core/remote-egress-core.ts';
import { proxyTrustEnv } from './core/sandbox-policy-core.ts';
import { createMitmCA, disposeMitmCA, secureContextFor } from './mitm-ca.ts';
import type { MitmCertificateAuthority } from './mitm-ca.ts';

const BRIDGE_WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const BRIDGE_WS_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const BRIDGE_WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_BRIDGE_REQUESTS = 64;
const MAX_BRIDGE_SOCKETS = 16;
const BRIDGE_NO_PROXY = '127.0.0.1,localhost,::1';

const BRIDGE_STRIPPED_HEADERS: ReadonlySet<string> = new Set([
  'host', 'connection', 'proxy-connection', 'upgrade', 'transfer-encoding', 'origin',
  'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol',
]);

interface SharedEgressAuthority {
  ensureReady(): Promise<{ trustEnv: Record<string, string>; secureContextFor: (hostname: string) => tls.SecureContext }>;
  trackBridge(closeBridge: () => Promise<void>): () => void;
  dispose(): Promise<void>;
}

interface PreparedRemoteEgressLaunch {
  proxyUrl: string;
  spawnEnv: Record<string, string | undefined>;
  close(): Promise<void>;
}

interface BridgeRuntime {
  readonly secureContextFor: (hostname: string) => tls.SecureContext;
  readonly grant: MachineEgressGrant;
  readonly origin: string;
  readonly allowedHostSet: ReadonlySet<string>;
  readonly logger: Pick<Console, 'warn'>;
  readonly activeSockets: Set<Duplex>;
  readonly activeWebSockets: Set<WebSocket>;
  readonly activeRequests: Set<http.ClientRequest>;
  readonly negotiatedProtocolByRequest: WeakMap<IncomingMessage, string>;
  readonly wsServer: WebSocketServer;
  inFlightSockets: number;
}

function createSharedEgressBridgeAuthority(logger: Pick<Console, 'warn'> = console): SharedEgressAuthority {
  let cachedCa: MitmCertificateAuthority | null = null;
  let initPromise: Promise<{ trustEnv: Record<string, string>; secureContextFor: (hostname: string) => tls.SecureContext }> | null = null;
  let disposeGeneration = 0;
  const activeBridgeClosers = new Set<() => Promise<void>>();

  function ensureReady(): Promise<{ trustEnv: Record<string, string>; secureContextFor: (hostname: string) => tls.SecureContext }> {
    if (initPromise === null) {
      const startedGeneration = disposeGeneration;
      initPromise = (async () => {
        const ca = await createMitmCA();
        if (startedGeneration !== disposeGeneration) {
          await disposeMitmCA(ca);
          throw new Error('egress CA authority was disposed during startup');
        }
        cachedCa = ca;
        const trustEnv = proxyTrustEnv({ trustBundlePath: ca.trustBundlePath, proxyCertificatePath: ca.certPath });
        return { trustEnv, secureContextFor: (hostname: string) => secureContextFor(ca, hostname) };
      })().catch((initError: unknown) => {
        if (startedGeneration === disposeGeneration) initPromise = null;
        throw initError;
      });
    }
    return initPromise.then((ready) => ({ trustEnv: { ...ready.trustEnv }, secureContextFor: ready.secureContextFor }));
  }

  return {
    ensureReady,
    trackBridge: (closeBridge) => {
      activeBridgeClosers.add(closeBridge);
      return () => { activeBridgeClosers.delete(closeBridge); };
    },
    dispose: async (): Promise<void> => {
      disposeGeneration += 1;
      const closers = [...activeBridgeClosers];
      activeBridgeClosers.clear();
      await Promise.all(closers.map((closeBridge) => closeBridge().catch((closeError: unknown) => {
        logger.warn(`[remote-egress-bridge] child bridge shutdown failed: ${errorMessage(closeError)}`);
      })));
      const activeCa = cachedCa;
      cachedCa = null;
      initPromise = null;
      if (activeCa !== null) await disposeMitmCA(activeCa);
    },
  };
}

function trackSocket(runtime: BridgeRuntime, socket: Duplex): void {
  runtime.activeSockets.add(socket);
  socket.once('close', () => { runtime.activeSockets.delete(socket); });
}

function tunnelDirectConnect(runtime: BridgeRuntime, clientSocket: Duplex, head: Buffer, target: { host: string; port: number }): void {
  const upstream = net.connect(target.port, target.host);
  trackSocket(runtime, upstream);
  let tunnelState: 'connecting' | 'open' = 'connecting';
  upstream.once('connect', () => {
    if (clientSocket.destroyed) { upstream.destroy(); return; }
    tunnelState = 'open';
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  const teardown = (): void => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstream.destroyed) upstream.destroy();
  };
  upstream.on('error', () => {
    if (tunnelState === 'connecting' && !clientSocket.destroyed && !clientSocket.writableEnded) clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    teardown();
  });
  clientSocket.on('error', teardown);
}

function forwardHeadersToGateway(rawHeaders: IncomingMessage['headers'], extras: Record<string, string>): Record<string, string> {
  const copied: Record<string, string> = {};
  for (const [headerName, headerValue] of Object.entries(rawHeaders)) {
    if (headerValue === undefined) continue;
    const lowerName = headerName.toLowerCase();
    if (BRIDGE_STRIPPED_HEADERS.has(lowerName)) continue;
    copied[lowerName] = Array.isArray(headerValue) ? headerValue.join(', ') : headerValue;
  }
  return { ...copied, ...extras };
}

function forwardMitmHttpRequest(runtime: BridgeRuntime, hostname: string, clientRequest: IncomingMessage, clientResponse: ServerResponse): void {
  if (runtime.activeRequests.size >= MAX_BRIDGE_REQUESTS) {
    clientRequest.resume();
    clientResponse.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'too many concurrent model requests' }));
    return;
  }
  const gatewayUrl = new URL(`${MACHINE_EGRESS_ROUTE}/${runtime.grant.grantId}${MACHINE_EGRESS_REQUEST_SUFFIX}`, runtime.origin);
  const openGatewayRequest = gatewayUrl.protocol === 'https:' ? https.request : http.request;
  const method = (clientRequest.method ?? 'GET').toUpperCase();
  const headers = forwardHeadersToGateway(clientRequest.headers, {
    authorization: `Bearer ${runtime.grant.token}`,
    [REMOTE_EGRESS_WIRE_PROFILE.methodHeader]: method,
    [REMOTE_EGRESS_WIRE_PROFILE.hostHeader]: hostname,
    [REMOTE_EGRESS_WIRE_PROFILE.pathHeader]: clientRequest.url ?? '/',
  });
  const gatewayRequest = openGatewayRequest(gatewayUrl, { method: REMOTE_EGRESS_WIRE_PROFILE.requestMethod, headers });
  runtime.activeRequests.add(gatewayRequest);
  gatewayRequest.once('close', () => { runtime.activeRequests.delete(gatewayRequest); });
  gatewayRequest.on('response', (gatewayResponse) => {
    const statusCode = gatewayResponse.statusCode ?? 502;
    const isBodyless = statusCode === 204 || statusCode === 304;
    const cleanHeaders = sanitizeEgressResponseHeaders(gatewayResponse.headers, { omitContentLength: method === 'HEAD' || isBodyless });
    if (method === 'HEAD' && !isBodyless) {
      const headLength = parseNumericContentLength(gatewayResponse.headers[REMOTE_EGRESS_WIRE_PROFILE.headContentLengthHeader]);
      if (headLength !== null) cleanHeaders['content-length'] = headLength;
    }
    clientResponse.writeHead(statusCode, cleanHeaders);
    clientResponse.flushHeaders();
    if (method === 'HEAD' || isBodyless) { gatewayResponse.resume(); clientResponse.end(); return; }
    gatewayResponse.on('error', () => { if (!clientResponse.destroyed) clientResponse.destroy(); });
    gatewayResponse.pipe(clientResponse);
  });
  gatewayRequest.on('error', (gatewayError) => {
    runtime.logger.warn(`[remote-egress-bridge] gateway request failed for ${hostname}: ${errorMessage(gatewayError)}`);
    if (!clientResponse.headersSent) {
      clientResponse.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'home egress gateway unreachable' }));
      return;
    }
    if (!clientResponse.destroyed) clientResponse.destroy();
  });
  clientRequest.on('aborted', () => { gatewayRequest.destroy(); });
  clientResponse.on('close', () => { if (!clientResponse.writableEnded) gatewayRequest.destroy(); });
  clientRequest.pipe(gatewayRequest);
}

function closeBridgePeerGracefully(peer: WebSocket, code: number, reason: Buffer): void {
  if (peer.readyState !== WebSocket.OPEN && peer.readyState !== WebSocket.CONNECTING) return;
  if (code === 1006) { peer.terminate(); return; }
  const normalized = normalizedWsClose(code, reason);
  if (normalized.code === null) { peer.close(); return; }
  peer.close(normalized.code, normalized.reason);
}

function pairBridgeWebSockets(runtime: BridgeRuntime, clientSocket: WebSocket, upstreamSocket: WebSocket, releaseSlot: () => void): void {
  runtime.activeWebSockets.add(clientSocket);
  const cleanup = (): void => { runtime.activeWebSockets.delete(clientSocket); runtime.activeWebSockets.delete(upstreamSocket); releaseSlot(); };
  const terminatePair = (): void => {
    cleanup();
    if (clientSocket.readyState === WebSocket.OPEN || clientSocket.readyState === WebSocket.CONNECTING) clientSocket.terminate();
    if (upstreamSocket.readyState === WebSocket.OPEN || upstreamSocket.readyState === WebSocket.CONNECTING) upstreamSocket.terminate();
  };
  const forward = (target: WebSocket, payload: Buffer, isBinary: boolean): void => {
    if (target.readyState !== WebSocket.OPEN) return;
    if (target.bufferedAmount > BRIDGE_WS_MAX_BUFFERED_BYTES) { terminatePair(); return; }
    target.send(isBinary ? payload : payload.toString('utf8'));
  };
  clientSocket.on('message', (payload, isBinary) => forward(upstreamSocket, payload, isBinary));
  upstreamSocket.on('message', (payload, isBinary) => forward(clientSocket, payload, isBinary));
  clientSocket.on('close', (code, reason) => { cleanup(); closeBridgePeerGracefully(upstreamSocket, code, reason); });
  upstreamSocket.on('close', (code, reason) => { cleanup(); closeBridgePeerGracefully(clientSocket, code, reason); });
  clientSocket.on('error', terminatePair);
  upstreamSocket.on('error', terminatePair);
}

function rejectTlsUpgrade(tlsSocket: Duplex, statusLine: string): void {
  if (tlsSocket.destroyed) return;
  tlsSocket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  tlsSocket.destroy();
}

function reserveBridgeWsSlot(runtime: BridgeRuntime): (() => void) | null {
  if (runtime.inFlightSockets >= MAX_BRIDGE_SOCKETS) return null;
  runtime.inFlightSockets += 1;
  let slotState: 'held' | 'released' = 'held';
  return () => { if (slotState === 'held') { slotState = 'released'; runtime.inFlightSockets = Math.max(0, runtime.inFlightSockets - 1); } };
}

function openGatewayWebSocket(gatewayUrl: URL, headers: Record<string, string>, protocols: readonly string[]): WebSocket {
  const socketOptions = { headers, maxPayload: BRIDGE_WS_MAX_PAYLOAD_BYTES, handshakeTimeout: BRIDGE_WS_HANDSHAKE_TIMEOUT_MS };
  return protocols.length > 0 ? new WebSocket(gatewayUrl.href, [...protocols], socketOptions) : new WebSocket(gatewayUrl.href, socketOptions);
}

function forwardMitmWsUpgrade(runtime: BridgeRuntime, hostname: string, clientRequest: IncomingMessage, tlsSocket: Duplex, head: Buffer): void {
  if (!isValidWsUpgradeHeaders(clientRequest.method, clientRequest.headers)) { rejectTlsUpgrade(tlsSocket, '400 Bad Request'); return; }
  const parsedProtocols = parseWsSubprotocols(clientRequest.headers['sec-websocket-protocol']);
  if (!parsedProtocols.ok) { rejectTlsUpgrade(tlsSocket, '400 Bad Request'); return; }
  const releaseSlot = reserveBridgeWsSlot(runtime);
  if (releaseSlot === null) { rejectTlsUpgrade(tlsSocket, '429 Too Many Requests'); return; }
  const gatewayUrl = new URL(`${MACHINE_EGRESS_ROUTE}/${runtime.grant.grantId}${MACHINE_EGRESS_SOCKET_SUFFIX}`, runtime.origin);
  gatewayUrl.protocol = gatewayUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  const headers = forwardHeadersToGateway(clientRequest.headers, {
    authorization: `Bearer ${runtime.grant.token}`,
    [REMOTE_EGRESS_WIRE_PROFILE.hostHeader]: hostname,
    [REMOTE_EGRESS_WIRE_PROFILE.pathHeader]: clientRequest.url ?? '/',
  });
  const upstreamSocket = openGatewayWebSocket(gatewayUrl, headers, parsedProtocols.protocols);
  runtime.activeWebSockets.add(upstreamSocket);
  let upgradeState: 'pending' | 'upgraded' = 'pending';
  const cleanupUnupgraded = (): void => { runtime.activeWebSockets.delete(upstreamSocket); upstreamSocket.terminate(); releaseSlot(); };
  const onPreUpgradeClose = (): void => { if (upgradeState === 'pending') cleanupUnupgraded(); };
  tlsSocket.once('close', onPreUpgradeClose);
  upstreamSocket.once('close', () => { runtime.activeWebSockets.delete(upstreamSocket); if (upgradeState === 'pending') releaseSlot(); });
  upstreamSocket.once('open', () => {
    tlsSocket.off('close', onPreUpgradeClose);
    if (tlsSocket.destroyed) { cleanupUnupgraded(); return; }
    runtime.negotiatedProtocolByRequest.set(clientRequest, upstreamSocket.protocol);
    try {
      runtime.wsServer.handleUpgrade(clientRequest, tlsSocket, head, (clientSocket) => {
        upgradeState = 'upgraded';
        pairBridgeWebSockets(runtime, clientSocket, upstreamSocket, releaseSlot);
      });
    } finally { if (upgradeState === 'pending') cleanupUnupgraded(); }
  });
  upstreamSocket.on('unexpected-response', (_upgradeRequest, upgradeResponse) => {
    tlsSocket.off('close', onPreUpgradeClose);
    runtime.activeWebSockets.delete(upstreamSocket); releaseSlot();
    upgradeResponse.resume();
    rejectTlsUpgrade(tlsSocket, `${upgradeResponse.statusCode ?? 502} Bad Gateway`);
  });
  upstreamSocket.once('error', () => {
    tlsSocket.off('close', onPreUpgradeClose);
    runtime.activeWebSockets.delete(upstreamSocket);
    if (upgradeState === 'pending') { releaseSlot(); rejectTlsUpgrade(tlsSocket, '502 Bad Gateway'); }
  });
}

function handleMitmConnect(runtime: BridgeRuntime, clientSocket: Duplex, head: Buffer, hostname: string): void {
  let secureContext: tls.SecureContext;
  try {
    secureContext = runtime.secureContextFor(hostname);
  } catch (certError) {
    runtime.logger.warn(`[remote-egress-bridge] leaf cert failed for ${hostname}: ${errorMessage(certError)}`);
    clientSocket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }
  clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  const tlsSocket = new tls.TLSSocket(clientSocket, { isServer: true, secureContext });
  trackSocket(runtime, tlsSocket);
  const mitmHttpServer = http.createServer((request, response) => forwardMitmHttpRequest(runtime, hostname, request, response));
  mitmHttpServer.on('upgrade', (request, upgradeSocket, upgradeHead) => forwardMitmWsUpgrade(runtime, hostname, request, upgradeSocket, upgradeHead));
  tlsSocket.on('error', () => { if (!clientSocket.destroyed) clientSocket.destroy(); });
  clientSocket.on('error', () => { if (!tlsSocket.destroyed) tlsSocket.destroy(); });
  if (head.length > 0) clientSocket.unshift(head);
  mitmHttpServer.emit('connection', tlsSocket);
}

function scrubbedInheritedSecretEnv(keepKeys: ReadonlySet<string>): Record<string, undefined> {
  const scrubbed: Record<string, undefined> = {};
  const adapterCredentialKeys = new Set(listAgentIds().flatMap((agentId) => getAdapter(agentId)?.credentialEnvNames ?? []));
  for (const key of Object.keys(process.env)) {
    if (keepKeys.has(key)) continue;
    if (isSecretEnvName(key) || adapterCredentialKeys.has(key)) scrubbed[key] = undefined;
  }
  return scrubbed;
}

async function preparePlaceholderHome(grant: MachineEgressGrant, homesBaseDir: string, logger: Pick<Console, 'warn'>): Promise<{ env: Record<string, string>; tempDir: string | null }> {
  const placeholderEnv: Record<string, string> = {};
  for (const [envKey, envValue] of Object.entries(grant.placeholderEnv)) {
    if (envValue !== undefined) placeholderEnv[envKey] = envValue;
  }
  if (grant.placeholderAuthJson === null) return { env: placeholderEnv, tempDir: null };
  await fsp.mkdir(homesBaseDir, { recursive: true, mode: 0o700 });
  const homeFolder = path.join(homesBaseDir, `${grant.agent}-${crypto.randomUUID()}`);
  await fsp.mkdir(homeFolder, { recursive: true, mode: 0o700 });
  holdAgentHome(homeFolder);
  try {
    if (grant.agent === 'codex') {
      await writeTextAtomic(path.join(homeFolder, 'auth.json'), grant.placeholderAuthJson, { mode: 0o600, enforceMode: true });
      return { env: { ...placeholderEnv, CODEX_HOME: homeFolder }, tempDir: homeFolder };
    }
    if (grant.agent === 'antigravity') {
      const tokenFile = path.join(homeFolder, ...ANTIGRAVITY_TOKEN_FILE_SEGMENTS);
      await fsp.mkdir(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
      await writeTextAtomic(tokenFile, grant.placeholderAuthJson, { mode: 0o600, enforceMode: true });
      return { env: { ...placeholderEnv, HOME: homeFolder }, tempDir: homeFolder };
    }
    releaseAgentHome(homeFolder);
    await fsp.rm(homeFolder, { recursive: true, force: true });
    return { env: placeholderEnv, tempDir: null };
  } catch (placeholderError) {
    releaseAgentHome(homeFolder);
    await fsp.rm(homeFolder, { recursive: true, force: true }).catch((rmError: unknown) => {
      logger.warn(`[remote-egress-bridge] failed placeholder rollback: ${errorMessage(rmError)}`);
    });
    throw placeholderError;
  }
}

function listenOnLoopback(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const boundAddress = server.address();
      if (boundAddress === null || typeof boundAddress === 'string') { reject(new Error('bridge server did not bind a TCP port')); return; }
      resolve(boundAddress.port);
    });
  });
}

async function closeBridgeRuntime(runtime: BridgeRuntime, proxyServer: http.Server, placeholderDir: string | null): Promise<void> {
  for (const activeRequest of [...runtime.activeRequests]) activeRequest.destroy();
  runtime.activeRequests.clear();
  for (const socket of [...runtime.activeWebSockets]) socket.terminate();
  runtime.activeWebSockets.clear();
  for (const socket of [...runtime.activeSockets]) socket.destroy();
  runtime.activeSockets.clear();
  runtime.inFlightSockets = 0;
  runtime.wsServer.close();
  proxyServer.closeAllConnections();
  await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  if (placeholderDir !== null) {
    releaseAgentHome(placeholderDir);
    await fsp.rm(placeholderDir, { recursive: true, force: true }).catch((rmError: unknown) => {
      runtime.logger.warn(`[remote-egress-bridge] temp dir cleanup failed: ${errorMessage(rmError)}`);
    });
  }
}

function createBridgeProxyServer(runtime: BridgeRuntime): http.Server {
  const proxyServer = http.createServer((_request, response) => {
    response.writeHead(405, { 'content-type': 'text/plain' }).end('CONNECT required');
  });
  proxyServer.on('connect', (request, clientSocket, head) => {
    trackSocket(runtime, clientSocket);
    const target = parseConnectAuthority(request.url ?? '');
    if (target === null) { clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); clientSocket.destroy(); return; }
    if (target.port === 443 && runtime.allowedHostSet.has(target.host)) { handleMitmConnect(runtime, clientSocket, head, target.host); return; }
    tunnelDirectConnect(runtime, clientSocket, head, target);
  });
  return proxyServer;
}

async function prepareRemoteEgressLaunch(options: {
  authority: SharedEgressAuthority;
  grant: MachineEgressGrant;
  expectedHomeOrigin?: string | null;
  homesBaseDir?: string;
  logger?: Pick<Console, 'warn'>;
}): Promise<{ ok: true; launch: PreparedRemoteEgressLaunch } | { ok: false; status: number; error: string }> {
  const checked = validateReceivedEgressGrant(options.grant, options.expectedHomeOrigin ?? null);
  if (!checked.ok) return { ok: false, status: 400, error: checked.error };
  const logger = options.logger ?? console;
  const readyAuthority = await options.authority.ensureReady();
  const negotiatedProtocolByRequest = new WeakMap<IncomingMessage, string>();
  const runtime: BridgeRuntime = {
    secureContextFor: readyAuthority.secureContextFor, grant: options.grant, origin: checked.origin,
    allowedHostSet: new Set(checked.allowedHosts), logger,
    activeSockets: new Set(), activeWebSockets: new Set(), activeRequests: new Set(), negotiatedProtocolByRequest,
    wsServer: new WebSocketServer({
      noServer: true, maxPayload: BRIDGE_WS_MAX_PAYLOAD_BYTES,
      handleProtocols: (_protocols, upgradeRequest) => negotiatedProtocolByRequest.get(upgradeRequest) || false,
    }),
    inFlightSockets: 0,
  };
  const homesBaseDir = options.homesBaseDir ?? egressAgentHomesRoot(process.env, os.homedir());
  const placeholder = await preparePlaceholderHome(options.grant, homesBaseDir, logger);
  const proxyServer = createBridgeProxyServer(runtime);
  try {
    const port = await listenOnLoopback(proxyServer);
    const proxyUrl = `http://127.0.0.1:${port}`;
    const keepKeys = new Set(Object.keys(placeholder.env));
    const spawnEnv: Record<string, string | undefined> = {
      ...scrubbedInheritedSecretEnv(keepKeys),
      ...readyAuthority.trustEnv,
      HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl,
      NO_PROXY: BRIDGE_NO_PROXY, no_proxy: BRIDGE_NO_PROXY,
      ...placeholder.env,
    };
    let closePromise: Promise<void> | null = null;
    let untrack = () => {};
    const close = (): Promise<void> => {
      closePromise ??= closeBridgeRuntime(runtime, proxyServer, placeholder.tempDir).finally(() => { untrack(); });
      return closePromise;
    };
    untrack = options.authority.trackBridge(close);
    return { ok: true, launch: { proxyUrl, spawnEnv, close } };
  } catch (startError) {
    if (placeholder.tempDir !== null) {
      releaseAgentHome(placeholder.tempDir);
      await fsp.rm(placeholder.tempDir, { recursive: true, force: true }).catch((rmError: unknown) => {
        logger.warn(`[remote-egress-bridge] failed cleanup after start error: ${errorMessage(rmError)}`);
      });
    }
    return { ok: false, status: 500, error: `could not start remote egress bridge: ${errorMessage(startError)}` };
  }
}

export { createSharedEgressBridgeAuthority, prepareRemoteEgressLaunch };
export type { PreparedRemoteEgressLaunch, SharedEgressAuthority };
