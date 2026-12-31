import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import type http from 'node:http';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import type { Express, Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import { CODEX_HOME_PROFILE, PLACEHOLDER_TOKEN } from '../../session/core/agent-home-core.ts';
import { clock } from '../../shared/clock.ts';
import { EgressGrantId, MACHINE_EGRESS_REQUEST_SUFFIX, MACHINE_EGRESS_ROUTE, REMOTE_EGRESS_WIRE_PROFILE } from '../../shared/contracts/machines.ts';
import type { EgressAgentId, MachineEgressGrant } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import { createHeartbeat } from '../ws-heartbeat.ts';
import { isKeyringLoginAgent, modelHostsOf, modelLoginFileFor } from './core/credential-decider-core.ts';
import { antigravityPlaceholderLogin } from './core/keyring-login-core.ts';
import {
  egressGrantIdFromSocketUrl, extractBearerToken, isMatchingGrantToken, isRedirectStatus, isValidWsUpgradeHeaders,
  nextEgressGrantState, normalizedWsClose, parseNumericContentLength, parseWsSubprotocols,
  sanitizeEgressRequestHeaders, sanitizeEgressResponseHeaders, validateEgressTarget,
} from './core/remote-egress-core.ts';
import type { EgressGrantEvent, EgressGrantState, ValidatedEgressTarget } from './core/remote-egress-core.ts';
import type { ModelLogin } from './credential-proxy.ts';
import type { ModelLoginAccess } from './sandbox-wiring.ts';

const DEFAULT_GRANT_TTL_MS = 12 * 60 * 60 * 1000;
const EGRESS_WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024;
const MAX_REQUESTS_PER_GRANT = 64;
const MAX_SOCKETS_PER_GRANT = 16;
const UPSTREAM_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const WS_HANDSHAKE_TIMEOUT_MS = 15_000;

interface RemoteEgressUpstream {
  openHttpRequest: (target: ValidatedEgressTarget, headers: Record<string, string>) => http.ClientRequest;
  openWebSocket: (target: ValidatedEgressTarget, headers: Record<string, string>, protocols?: readonly string[]) => WebSocket;
}

interface RemoteEgressGatewayOptions {
  modelLogins: Pick<ModelLoginAccess, 'readModelToken' | 'readKeyringLogin' | 'watchLogin' | 'refreshIfDue'>;
  isRemoteRequest: (request: IncomingMessage) => boolean;
  isDeviceTrusted: (deviceId: string) => boolean;
  isOwner?: (request: IncomingMessage) => boolean;
  upstream?: RemoteEgressUpstream;
  homeDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  logger?: Pick<Console, 'warn'>;
}

interface IssueEgressGrantRequest {
  childId: string;
  machineId: string;
  deviceId: string | null;
  agent: EgressAgentId;
  accountFolder: string | null;
  egressBaseUrl?: string;
  ttlMs?: number;
}

type IssueEgressGrantOutcome = { ok: true; grant: MachineEgressGrant } | { ok: false; status: number; error: string };

interface ActiveEgressGrant {
  readonly grantId: string;
  readonly token: string;
  readonly childId: string;
  readonly machineId: string;
  readonly deviceId: string | null;
  readonly agent: EgressAgentId;
  readonly login: ModelLogin;
  state: EgressGrantState;
  readonly expiresAtMs: number;
  ttlTimer: TimerHandle | null;
  unwatchLogin: () => void;
  inFlightRequests: number;
  inFlightSockets: number;
  readonly activeRequests: Set<http.ClientRequest>;
  readonly activeSockets: Set<WebSocket>;
}

interface GatewayRuntime {
  readonly options: RemoteEgressGatewayOptions;
  readonly upstream: RemoteEgressUpstream;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  readonly setTimeoutFn: SetTimeoutFn;
  readonly clearTimeoutFn: ClearTimeoutFn;
  readonly logger: Pick<Console, 'warn'>;
  readonly grantsById: Map<string, ActiveEgressGrant>;
  readonly grantIdsByChildId: Map<string, Set<string>>;
  readonly grantIdsByMachineId: Map<string, Set<string>>;
  readonly negotiatedProtocolByRequest: WeakMap<IncomingMessage, string>;
  readonly wsServer: WebSocketServer;
  readonly heartbeat: ReturnType<typeof createHeartbeat>;
  isStopped: boolean;
}

function defaultUpstream(): RemoteEgressUpstream {
  return {
    openHttpRequest: (target, headers) => https.request({ host: target.host, port: 443, servername: target.host, method: target.method, path: target.path, headers }),
    openWebSocket: (target, headers, protocols) => {
      const url = `wss://${target.host}${target.path}`;
      const socketOptions = { headers, maxPayload: EGRESS_WS_MAX_PAYLOAD_BYTES, handshakeTimeout: WS_HANDSHAKE_TIMEOUT_MS };
      return protocols && protocols.length > 0 ? new WebSocket(url, [...protocols], socketOptions) : new WebSocket(url, socketOptions);
    },
  };
}

function indexGrant(runtime: GatewayRuntime, grant: ActiveEgressGrant): void {
  runtime.grantsById.set(grant.grantId, grant);
  const childSet = runtime.grantIdsByChildId.get(grant.childId) ?? new Set<string>();
  childSet.add(grant.grantId);
  runtime.grantIdsByChildId.set(grant.childId, childSet);
  const machineSet = runtime.grantIdsByMachineId.get(grant.machineId) ?? new Set<string>();
  machineSet.add(grant.grantId);
  runtime.grantIdsByMachineId.set(grant.machineId, machineSet);
}

function revokeGrant(runtime: GatewayRuntime, grant: ActiveEgressGrant, event: Exclude<EgressGrantEvent, 'request_authorized'>): void {
  if (grant.state === 'revoked') return;
  grant.state = nextEgressGrantState(grant.state, event);
  if (grant.ttlTimer !== null) { runtime.clearTimeoutFn(grant.ttlTimer); grant.ttlTimer = null; }
  runtime.grantsById.delete(grant.grantId);
  const childSet = runtime.grantIdsByChildId.get(grant.childId);
  childSet?.delete(grant.grantId);
  if (childSet?.size === 0) runtime.grantIdsByChildId.delete(grant.childId);
  const machineSet = runtime.grantIdsByMachineId.get(grant.machineId);
  machineSet?.delete(grant.grantId);
  if (machineSet?.size === 0) runtime.grantIdsByMachineId.delete(grant.machineId);
  grant.unwatchLogin();
  for (const upstreamRequest of [...grant.activeRequests]) upstreamRequest.destroy();
  grant.activeRequests.clear();
  for (const socket of [...grant.activeSockets]) socket.terminate();
  grant.activeSockets.clear();
  grant.inFlightRequests = 0;
  grant.inFlightSockets = 0;
}

async function resolveHomeLoginForGrant(
  runtime: GatewayRuntime,
  agent: EgressAgentId,
  accountFolder: string | null,
): Promise<{ ok: true; login: ModelLogin; placeholderAuthJson: string | null; placeholderEnv: Partial<Record<'CLAUDE_CODE_OAUTH_TOKEN', string>> } | { ok: false; status: number; error: string }> {
  if (isKeyringLoginAgent(agent)) {
    const keyringRead = await runtime.options.modelLogins.readKeyringLogin(agent);
    if ('refusal' in keyringRead) return { ok: false, status: 409, error: `home ${agent} login is unavailable: ${keyringRead.refusal}` };
    const placeholder = antigravityPlaceholderLogin(keyringRead.secret, runtime.now(), PLACEHOLDER_TOKEN);
    if ('refusal' in placeholder) return { ok: false, status: 409, error: `home ${agent} login cannot be proxied: ${placeholder.refusal}` };
    return { ok: true, login: { agent, loginFile: null }, placeholderAuthJson: placeholder.placeholder, placeholderEnv: {} };
  }
  const loginFile = modelLoginFileFor(agent, runtime.env, runtime.homeDir, accountFolder);
  if (loginFile === null) return { ok: false, status: 400, error: `${agent} does not support home subscription egress` };
  const canonicalLoginFile = await fsp.realpath(loginFile).catch(() => loginFile);
  const rawLoginText = await fsp.readFile(canonicalLoginFile, 'utf8').catch(() => null);
  if (rawLoginText === null) return { ok: false, status: 409, error: `home ${agent} subscription login is missing or unreadable` };
  if (agent === 'codex') {
    const placeholder = CODEX_HOME_PROFILE.sandboxLogin?.placeholderOf(rawLoginText, runtime.now());
    if (placeholder === undefined) return { ok: false, status: 500, error: 'codex placeholder builder is unavailable' };
    if ('refusal' in placeholder) return { ok: false, status: 409, error: `home codex login cannot be proxied: ${placeholder.refusal}` };
    return { ok: true, login: { agent, loginFile: canonicalLoginFile }, placeholderAuthJson: placeholder.placeholder, placeholderEnv: {} };
  }
  return { ok: true, login: { agent, loginFile: canonicalLoginFile }, placeholderAuthJson: null, placeholderEnv: { CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN } };
}

async function issueEgressGrant(runtime: GatewayRuntime, request: IssueEgressGrantRequest): Promise<IssueEgressGrantOutcome> {
  if (runtime.isStopped) return { ok: false, status: 503, error: 'home egress gateway is shutting down' };
  const resolved = await resolveHomeLoginForGrant(runtime, request.agent, request.accountFolder);
  if (!resolved.ok) return resolved;
  if (runtime.isStopped) return { ok: false, status: 503, error: 'home egress gateway is shutting down' };
  const watch = runtime.options.modelLogins.watchLogin(resolved.login);
  await watch.ready.catch((watchError: unknown) => { runtime.logger.warn(`[remote-egress] login watch warm-up failed for ${request.agent}: ${errorMessage(watchError)}`); });
  if (runtime.isStopped) { watch.unwatch(); return { ok: false, status: 503, error: 'home egress gateway is shutting down' }; }
  const initialToken = await runtime.options.modelLogins.readModelToken(resolved.login).catch(() => null);
  if (runtime.isStopped) { watch.unwatch(); return { ok: false, status: 503, error: 'home egress gateway is shutting down' }; }
  if (initialToken === null) { watch.unwatch(); return { ok: false, status: 409, error: `home ${request.agent} subscription token could not be read` }; }
  const ttlMs = Math.min(Math.max(1000, request.ttlMs ?? DEFAULT_GRANT_TTL_MS), REMOTE_EGRESS_WIRE_PROFILE.maxGrantTtlMs);
  const grantId = crypto.randomBytes(16).toString('hex');
  const token = crypto.randomBytes(32).toString('base64url');
  const activeGrant: ActiveEgressGrant = {
    grantId, token, childId: request.childId, machineId: request.machineId, deviceId: request.deviceId,
    agent: request.agent, login: resolved.login, state: 'issued', expiresAtMs: runtime.now() + ttlMs,
    ttlTimer: null, unwatchLogin: watch.unwatch, inFlightRequests: 0, inFlightSockets: 0, activeRequests: new Set(), activeSockets: new Set(),
  };
  activeGrant.ttlTimer = unrefTimer(runtime.setTimeoutFn(() => revokeGrant(runtime, activeGrant, 'ttl_expired'), ttlMs));
  indexGrant(runtime, activeGrant);
  return {
    ok: true,
    grant: {
      grantId, token, agent: request.agent, ...(request.egressBaseUrl === undefined ? {} : { egressBaseUrl: request.egressBaseUrl }),
      hosts: [...modelHostsOf(request.agent)], placeholderAuthJson: resolved.placeholderAuthJson, placeholderEnv: resolved.placeholderEnv,
    },
  };
}

function checkGrantStillLive(runtime: GatewayRuntime, grant: ActiveEgressGrant): { ok: true } | { ok: false; status: number; error: string } {
  if (runtime.isStopped) return { ok: false, status: 503, error: 'egress gateway stopped' };
  if (grant.state === 'revoked') return { ok: false, status: 401, error: 'egress grant is unknown or revoked' };
  if (runtime.now() >= grant.expiresAtMs) { revokeGrant(runtime, grant, 'ttl_expired'); return { ok: false, status: 401, error: 'egress grant expired' }; }
  if (grant.deviceId !== null && !runtime.options.isDeviceTrusted(grant.deviceId)) { revokeGrant(runtime, grant, 'machine_unlinked'); return { ok: false, status: 403, error: 'linked machine pairing was revoked' }; }
  return { ok: true };
}

function authorizeGrant(runtime: GatewayRuntime, grantId: string, authorizationHeader: string | string[] | undefined): { ok: true; grant: ActiveEgressGrant } | { ok: false; status: number; error: string } {
  if (runtime.isStopped) return { ok: false, status: 503, error: 'egress gateway stopped' };
  if (!EgressGrantId.safeParse(grantId).success) return { ok: false, status: 401, error: 'invalid egress grant' };
  const grant = runtime.grantsById.get(grantId);
  if (grant === undefined) return { ok: false, status: 401, error: 'egress grant is unknown or revoked' };
  const bearer = extractBearerToken(authorizationHeader);
  if (bearer === null || !isMatchingGrantToken(grant.token, bearer)) return { ok: false, status: 401, error: 'invalid egress grant bearer' };
  const stillLive = checkGrantStillLive(runtime, grant);
  if (!stillLive.ok) return stillLive;
  grant.state = nextEgressGrantState(grant.state, 'request_authorized');
  return { ok: true, grant };
}

function headerLineOf(headers: IncomingMessage['headers'], name: string): string {
  const raw = headers[name];
  return Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
}

function refuseHttp(request: Request, response: Response, status: number, error: string): void {
  request.resume();
  if (response.headersSent) return;
  response.setHeader('Cache-Control', 'no-store');
  response.status(status).json({ error });
}

function isBodylessStatus(statusCode: number): boolean {
  return statusCode === 204 || statusCode === 304;
}

function writeUpstreamResponseHead(target: ValidatedEgressTarget, upstreamResponse: IncomingMessage, response: Response): void {
  const statusCode = upstreamResponse.statusCode ?? 502;
  const isHead = target.method === 'HEAD';
  const isBodyless = isBodylessStatus(statusCode);
  const cleanHeaders = sanitizeEgressResponseHeaders(upstreamResponse.headers, { omitContentLength: isHead || isBodyless });
  response.status(statusCode);
  for (const [headerName, headerValue] of Object.entries(cleanHeaders)) response.setHeader(headerName, headerValue);
  if (isHead && !isBodyless) {
    const headLength = parseNumericContentLength(upstreamResponse.headers['content-length']);
    if (headLength !== null) response.setHeader(REMOTE_EGRESS_WIRE_PROFILE.headContentLengthHeader, headLength);
    response.setHeader('content-length', '0');
  }
  response.setHeader('Cache-Control', 'no-store');
  response.flushHeaders();
}

function streamUpstreamHttp(runtime: GatewayRuntime, upstreamCall: { grant: ActiveEgressGrant; target: ValidatedEgressTarget; liveToken: string; releaseSlot: () => void }, request: Request, response: Response): void {
  const { grant, target, liveToken, releaseSlot } = upstreamCall;
  const upstreamRequest = runtime.upstream.openHttpRequest(target, sanitizeEgressRequestHeaders(request.headers, { host: target.host, bearerToken: liveToken }));
  grant.activeRequests.add(upstreamRequest);
  upstreamRequest.setTimeout(UPSTREAM_REQUEST_TIMEOUT_MS, () => { upstreamRequest.destroy(new Error('upstream model request timed out')); });
  const detachRequest = (): void => { grant.activeRequests.delete(upstreamRequest); releaseSlot(); };
  upstreamRequest.once('close', detachRequest);
  upstreamRequest.on('response', (upstreamResponse) => {
    const statusCode = upstreamResponse.statusCode ?? 502;
    if (isRedirectStatus(statusCode)) { upstreamResponse.resume(); upstreamResponse.destroy(); refuseHttp(request, response, 502, 'upstream redirect refused by home egress gateway'); return; }
    if (statusCode === 401) {
      runtime.options.modelLogins.refreshIfDue(grant.login).catch((refreshError: unknown) => { runtime.logger.warn(`[remote-egress] refresh after 401 failed: ${errorMessage(refreshError)}`); });
    }
    writeUpstreamResponseHead(target, upstreamResponse, response);
    if (target.method === 'HEAD' || isBodylessStatus(statusCode)) { upstreamResponse.resume(); response.end(); return; }
    upstreamResponse.on('error', () => { if (!response.destroyed) response.destroy(); });
    upstreamResponse.pipe(response);
  });
  upstreamRequest.on('error', (upstreamError) => {
    detachRequest();
    if (!response.headersSent) { response.setHeader('Cache-Control', 'no-store'); response.status(502).json({ error: `upstream model request failed: ${errorMessage(upstreamError)}` }); return; }
    if (!response.destroyed) response.destroy();
  });
  request.on('aborted', () => { upstreamRequest.destroy(); });
  response.on('close', () => { if (!response.writableEnded) upstreamRequest.destroy(); });
  request.pipe(upstreamRequest);
}

function reserveGrantCounter(read: () => number, write: (next: number) => void, max: number): (() => void) | null {
  if (read() >= max) return null;
  write(read() + 1);
  let slotState: 'held' | 'released' = 'held';
  return () => { if (slotState === 'held') { slotState = 'released'; write(Math.max(0, read() - 1)); } };
}

async function handleHttpEgressRequest(runtime: GatewayRuntime, request: Request, response: Response): Promise<void> {
  if (!runtime.options.isRemoteRequest(request)) { refuseHttp(request, response, 404, 'answered on the remote listener only'); return; }
  if (request.headers.origin !== undefined) { refuseHttp(request, response, 403, 'browser origins are not allowed on remote egress'); return; }
  if (runtime.options.isOwner && !runtime.options.isOwner(request)) { refuseHttp(request, response, 403, 'not owner'); return; }
  const authorized = authorizeGrant(runtime, String(request.params.grantId ?? ''), request.headers.authorization);
  if (!authorized.ok) { refuseHttp(request, response, authorized.status, authorized.error); return; }
  const { grant } = authorized;
  const validated = validateEgressTarget(grant.agent, {
    method: headerLineOf(request.headers, REMOTE_EGRESS_WIRE_PROFILE.methodHeader),
    host: headerLineOf(request.headers, REMOTE_EGRESS_WIRE_PROFILE.hostHeader),
    path: headerLineOf(request.headers, REMOTE_EGRESS_WIRE_PROFILE.pathHeader),
    protocol: 'https',
  });
  if (!validated.ok) { refuseHttp(request, response, validated.status, validated.error); return; }
  const releaseSlot = reserveGrantCounter(() => grant.inFlightRequests, (next) => { grant.inFlightRequests = next; }, MAX_REQUESTS_PER_GRANT);
  if (releaseSlot === null) { refuseHttp(request, response, 429, 'too many concurrent egress requests'); return; }
  const liveToken = await runtime.options.modelLogins.readModelToken(grant.login).catch(() => null);
  if (request.destroyed || response.destroyed) { releaseSlot(); return; }
  const stillLive = checkGrantStillLive(runtime, grant);
  if (!stillLive.ok) { releaseSlot(); refuseHttp(request, response, stillLive.status, stillLive.error); return; }
  if (liveToken === null) { releaseSlot(); refuseHttp(request, response, 503, 'home model login is currently unavailable'); return; }
  streamUpstreamHttp(runtime, { grant, target: validated.target, liveToken, releaseSlot }, request, response);
}

function rejectRawUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function closePeerGracefully(peer: WebSocket, code: number, reason: Buffer): void {
  if (peer.readyState !== WebSocket.OPEN && peer.readyState !== WebSocket.CONNECTING) return;
  if (code === 1006) { peer.terminate(); return; }
  const normalized = normalizedWsClose(code, reason);
  if (normalized.code === null) { peer.close(); return; }
  peer.close(normalized.code, normalized.reason);
}

function bridgeWebSockets(runtime: GatewayRuntime, grant: ActiveEgressGrant, clientSocket: WebSocket, upstreamSocket: WebSocket, releaseSlot: () => void): void {
  grant.activeSockets.add(clientSocket);
  grant.activeSockets.add(upstreamSocket);
  runtime.heartbeat.track(clientSocket);
  runtime.heartbeat.start();
  const cleanup = (): void => { grant.activeSockets.delete(clientSocket); grant.activeSockets.delete(upstreamSocket); releaseSlot(); };
  const terminateBoth = (): void => {
    cleanup();
    if (clientSocket.readyState === WebSocket.OPEN || clientSocket.readyState === WebSocket.CONNECTING) clientSocket.terminate();
    if (upstreamSocket.readyState === WebSocket.OPEN || upstreamSocket.readyState === WebSocket.CONNECTING) upstreamSocket.terminate();
  };
  const forwardFrame = (target: WebSocket, payload: Buffer, isBinary: boolean): void => {
    if (target.readyState !== WebSocket.OPEN) return;
    if (target.bufferedAmount > MAX_WS_BUFFERED_BYTES) { terminateBoth(); return; }
    target.send(isBinary ? payload : payload.toString('utf8'));
  };
  clientSocket.on('message', (payload, isBinary) => forwardFrame(upstreamSocket, payload, isBinary));
  upstreamSocket.on('message', (payload, isBinary) => forwardFrame(clientSocket, payload, isBinary));
  clientSocket.on('close', (code, reason) => { cleanup(); closePeerGracefully(upstreamSocket, code, reason); });
  upstreamSocket.on('close', (code, reason) => { cleanup(); closePeerGracefully(clientSocket, code, reason); });
  clientSocket.on('error', terminateBoth);
  upstreamSocket.on('error', terminateBoth);
}

function attachUpstreamWsUpgrade(
  runtime: GatewayRuntime,
  upgrade: { grant: ActiveEgressGrant; target: ValidatedEgressTarget; liveToken: string; protocols: readonly string[]; request: IncomingMessage; socket: Duplex; head: Buffer; releaseSlot: () => void },
  onDone: () => void,
): WebSocket {
  const { grant, target, liveToken, protocols, request, socket, head, releaseSlot } = upgrade;
  const upstreamSocket = runtime.upstream.openWebSocket(target, sanitizeEgressRequestHeaders(request.headers, { host: target.host, bearerToken: liveToken }), protocols);
  grant.activeSockets.add(upstreamSocket);
  let upgradeState: 'pending' | 'upgraded' | 'rejected' = 'pending';
  const cleanupUnupgraded = (): void => { grant.activeSockets.delete(upstreamSocket); upstreamSocket.terminate(); releaseSlot(); };
  upstreamSocket.once('close', () => { grant.activeSockets.delete(upstreamSocket); if (upgradeState === 'pending') releaseSlot(); });
  upstreamSocket.once('open', () => {
    const stillLive = checkGrantStillLive(runtime, grant);
    if (socket.destroyed || !stillLive.ok) { cleanupUnupgraded(); onDone(); rejectRawUpgrade(socket, stillLive.ok ? 401 : stillLive.status, 'Unauthorized'); return; }
    onDone();
    runtime.negotiatedProtocolByRequest.set(request, upstreamSocket.protocol);
    try {
      runtime.wsServer.handleUpgrade(request, socket, head, (clientSocket) => {
        if (!checkGrantStillLive(runtime, grant).ok) { upgradeState = 'rejected'; clientSocket.terminate(); cleanupUnupgraded(); return; }
        upgradeState = 'upgraded';
        bridgeWebSockets(runtime, grant, clientSocket, upstreamSocket, releaseSlot);
      });
    } finally { if (upgradeState === 'pending') cleanupUnupgraded(); }
  });
  upstreamSocket.on('unexpected-response', (_upgradeRequest, upstreamResponse) => {
    grant.activeSockets.delete(upstreamSocket); releaseSlot();
    const statusCode = upstreamResponse.statusCode ?? 502;
    upstreamResponse.resume(); onDone();
    if (isRedirectStatus(statusCode)) { rejectRawUpgrade(socket, 502, 'Bad Gateway'); return; }
    if (statusCode === 401) {
      runtime.options.modelLogins.refreshIfDue(grant.login).catch((refreshError: unknown) => { runtime.logger.warn(`[remote-egress] refresh after WS 401 failed: ${errorMessage(refreshError)}`); });
    }
    rejectRawUpgrade(socket, statusCode, 'Upstream Rejected');
  });
  upstreamSocket.once('error', () => { grant.activeSockets.delete(upstreamSocket); onDone(); if (upgradeState === 'pending') { releaseSlot(); rejectRawUpgrade(socket, 502, 'Bad Gateway'); } });
  return upstreamSocket;
}

function validateWsUpgradeEnvelope(runtime: GatewayRuntime, request: IncomingMessage): { ok: true; grant: ActiveEgressGrant; target: ValidatedEgressTarget; protocols: string[] } | { ok: false; status: number; reason: string } {
  if (!runtime.options.isRemoteRequest(request) || request.headers.origin !== undefined) return { ok: false, status: 401, reason: 'Unauthorized' };
  if (runtime.options.isOwner && !runtime.options.isOwner(request)) return { ok: false, status: 403, reason: 'Forbidden' };
  if (!isValidWsUpgradeHeaders(request.method, request.headers)) return { ok: false, status: 400, reason: 'Bad Request' };
  const grantId = egressGrantIdFromSocketUrl(request.url);
  if (grantId === null) return { ok: false, status: 404, reason: 'Not Found' };
  const authorized = authorizeGrant(runtime, grantId, request.headers.authorization);
  if (!authorized.ok) return { ok: false, status: authorized.status, reason: 'Unauthorized' };
  const validated = validateEgressTarget(authorized.grant.agent, {
    method: 'GET', host: headerLineOf(request.headers, REMOTE_EGRESS_WIRE_PROFILE.hostHeader),
    path: headerLineOf(request.headers, REMOTE_EGRESS_WIRE_PROFILE.pathHeader), protocol: 'wss',
  });
  if (!validated.ok) return { ok: false, status: validated.status, reason: 'Forbidden' };
  const parsedProtocols = parseWsSubprotocols(request.headers['sec-websocket-protocol']);
  if (!parsedProtocols.ok) return { ok: false, status: 400, reason: 'Bad Request' };
  return { ok: true, grant: authorized.grant, target: validated.target, protocols: parsedProtocols.protocols };
}

async function handleWsEgressUpgrade(runtime: GatewayRuntime, request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
  let pendingUpstream: WebSocket | null = null;
  let activeGrant: ActiveEgressGrant | null = null;
  let releaseSlot = (): void => {};
  const teardownPending = (): void => {
    if (pendingUpstream !== null) { activeGrant?.activeSockets.delete(pendingUpstream); pendingUpstream.terminate(); pendingUpstream = null; }
    releaseSlot();
    if (!socket.destroyed) socket.destroy();
  };
  const detachPreUpgrade = (): void => { socket.off('error', teardownPending); socket.off('close', teardownPending); };
  const rejectEarly = (statusCode: number, reason: string): void => { detachPreUpgrade(); releaseSlot(); rejectRawUpgrade(socket, statusCode, reason); };
  socket.on('error', teardownPending);
  socket.once('close', teardownPending);
  const envelope = validateWsUpgradeEnvelope(runtime, request);
  if (!envelope.ok) { rejectEarly(envelope.status, envelope.reason); return; }
  activeGrant = envelope.grant;
  const reserved = reserveGrantCounter(() => envelope.grant.inFlightSockets, (next) => { envelope.grant.inFlightSockets = next; }, MAX_SOCKETS_PER_GRANT);
  if (reserved === null) { rejectEarly(429, 'Too Many Requests'); return; }
  releaseSlot = reserved;
  const liveToken = await runtime.options.modelLogins.readModelToken(envelope.grant.login).catch(() => null);
  if (socket.destroyed) { detachPreUpgrade(); releaseSlot(); return; }
  const stillLive = checkGrantStillLive(runtime, envelope.grant);
  if (!stillLive.ok) { rejectEarly(stillLive.status, 'Unauthorized'); return; }
  if (liveToken === null) { rejectEarly(503, 'Service Unavailable'); return; }
  pendingUpstream = attachUpstreamWsUpgrade(runtime, { grant: envelope.grant, target: envelope.target, liveToken, protocols: envelope.protocols, request, socket, head, releaseSlot }, detachPreUpgrade);
}

function createRemoteEgressGateway(options: RemoteEgressGatewayOptions) {
  const now = options.now ?? clock.nowMs;
  const logger = options.logger ?? console;
  const negotiatedProtocolByRequest = new WeakMap<IncomingMessage, string>();
  const wsServer = new WebSocketServer({
    noServer: true, maxPayload: EGRESS_WS_MAX_PAYLOAD_BYTES,
    handleProtocols: (_protocols, upgradeRequest) => negotiatedProtocolByRequest.get(upgradeRequest) || false,
  });
  const heartbeat = createHeartbeat({ servers: [wsServer], now, warn: (message) => logger.warn(message) });
  const runtime: GatewayRuntime = {
    options, upstream: options.upstream ?? defaultUpstream(), homeDir: options.homeDir ?? os.homedir(),
    env: options.env ?? process.env, now,
    setTimeoutFn: options.setTimeoutFn ?? DEFAULT_TIMER_FNS.setTimeoutFn,
    clearTimeoutFn: options.clearTimeoutFn ?? DEFAULT_TIMER_FNS.clearTimeoutFn,
    logger, grantsById: new Map(), grantIdsByChildId: new Map(), grantIdsByMachineId: new Map(),
    negotiatedProtocolByRequest, wsServer, heartbeat, isStopped: false,
  };
  return {
    issueGrant: (request: IssueEgressGrantRequest) => issueEgressGrant(runtime, request),
    revokeByChild: (childId: string): void => {
      for (const grantId of [...(runtime.grantIdsByChildId.get(childId) ?? [])]) { const grant = runtime.grantsById.get(grantId); if (grant !== undefined) revokeGrant(runtime, grant, 'child_ended'); }
    },
    revokeByMachine: (machineId: string): void => {
      for (const grantId of [...(runtime.grantIdsByMachineId.get(machineId) ?? [])]) { const grant = runtime.grantsById.get(grantId); if (grant !== undefined) revokeGrant(runtime, grant, 'machine_unlinked'); }
    },
    revokeUntrusted: (): void => {
      for (const grant of [...runtime.grantsById.values()]) { if (grant.deviceId !== null && !runtime.options.isDeviceTrusted(grant.deviceId)) revokeGrant(runtime, grant, 'machine_unlinked'); }
    },
    activeGrantCount: (): number => runtime.grantsById.size,
    mountRoutes: (app: Express): void => {
      app.post(`${MACHINE_EGRESS_ROUTE}/:grantId${MACHINE_EGRESS_REQUEST_SUFFIX}`, (request, response) => {
        handleHttpEgressRequest(runtime, request, response).catch((routeError: unknown) => { runtime.logger.warn(`[remote-egress] HTTP handler failed: ${errorMessage(routeError)}`); refuseHttp(request, response, 500, 'home egress request failed'); });
      });
    },
    handleWsUpgrade: (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      handleWsEgressUpgrade(runtime, request, socket, head).catch((upgradeError: unknown) => { runtime.logger.warn(`[remote-egress] WS upgrade handler failed: ${errorMessage(upgradeError)}`); rejectRawUpgrade(socket, 500, 'Internal Server Error'); });
    },
    stop: (): void => {
      runtime.isStopped = true;
      runtime.heartbeat.stop();
      for (const grant of [...runtime.grantsById.values()]) revokeGrant(runtime, grant, 'child_ended');
      runtime.wsServer.close();
    },
  };
}

type RemoteEgressGateway = ReturnType<typeof createRemoteEgressGateway>;

export { createRemoteEgressGateway };
export type { RemoteEgressGateway, RemoteEgressUpstream };
