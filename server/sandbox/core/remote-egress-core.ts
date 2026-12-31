import crypto from 'node:crypto';

import type { SpawnEgress } from '../../../shared/contracts/agent-spawn.ts';
import { EgressAgentId, EgressGrantId, MACHINE_EGRESS_MIN_PROTOCOL_VERSION, MACHINE_EGRESS_ROUTE, MACHINE_EGRESS_SOCKET_SUFFIX, REMOTE_EGRESS_WIRE_PROFILE } from '../../../shared/contracts/machines.ts';
import type { EgressAgentId as EgressAgentIdType, MachineEgressGrant } from '../../../shared/contracts/machines.ts';
import { isLoopbackHost, remotePublicOriginOf } from '../../core/remote-config.ts';
import { truncateUtf8Bytes } from '../../machines/core/hand-link-core.ts';
import { isPathCredentialed, modelHostsOf } from './credential-decider-core.ts';

const EGRESS_HEAD_CONTENT_LENGTH_HEADER = REMOTE_EGRESS_WIRE_PROFILE.headContentLengthHeader;
const MAX_WS_CLOSE_REASON_BYTES = 123;
const WS_SUBPROTOCOL_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([300, 301, 302, 303, 305, 307, 308]);

type EgressGrantState = 'issued' | 'active' | 'revoked';
type EgressGrantEvent = 'request_authorized' | 'child_ended' | 'machine_unlinked' | 'ttl_expired';

const EGRESS_GRANT_TRANSITIONS: Readonly<Record<EgressGrantState, Readonly<Partial<Record<EgressGrantEvent, EgressGrantState>>>>> = Object.freeze({
  issued: { request_authorized: 'active', child_ended: 'revoked', machine_unlinked: 'revoked', ttl_expired: 'revoked' },
  active: { child_ended: 'revoked', machine_unlinked: 'revoked', ttl_expired: 'revoked' },
  revoked: {},
});

const ALLOWED_HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const BEARER_HEADER_PATTERN = /^Bearer\s+(\S+)$/i;
const SAFE_HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const UNSAFE_PATH_PATTERN = /(?:^|\/)\.\.(?:\/|$)|%2e|%2f|%5c|\\|[\x00-\x1f\x7f]/i;
const WS_KEY_PATTERN = /^[A-Za-z0-9+/]{22}==$/;
const DIGITS_ONLY_PATTERN = /^\d+$/;
const RESERVED_WS_CLOSE_CODES: ReadonlySet<number> = new Set([1004, 1005, 1006, 1015]);

const STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'cookie',
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'forwarded',
  'x-real-ip',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
]);

const STRIPPED_REQUEST_PREFIXES: readonly string[] = Object.freeze(['cf-', 'x-forwarded-', 'x-glimmervoid-', 'tailscale-']);
const STRIPPED_RESPONSE_PREFIXES: readonly string[] = Object.freeze(['x-glimmervoid-']);

const STRIPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'set-cookie',
  'set-cookie2',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  EGRESS_HEAD_CONTENT_LENGTH_HEADER,
]);

interface ValidatedEgressTarget {
  method: string;
  host: string;
  path: string;
  protocol: 'https' | 'wss';
}

type TargetValidation = { ok: true; target: ValidatedEgressTarget } | { ok: false; status: number; error: string };

function nextEgressGrantState(state: EgressGrantState, event: EgressGrantEvent): EgressGrantState {
  return EGRESS_GRANT_TRANSITIONS[state][event] ?? state;
}

function isEgressAgentId(agent: string): agent is EgressAgentIdType {
  return EgressAgentId.safeParse(agent).success;
}

function peerSupportsHomeEgress(peerProtocol: number | null | undefined): boolean {
  return typeof peerProtocol === 'number' && peerProtocol >= MACHINE_EGRESS_MIN_PROTOCOL_VERSION;
}

function sha256Digest(text: string): Buffer {
  return crypto.createHash('sha256').update(text, 'utf8').digest();
}

function isMatchingGrantToken(expectedToken: string, candidateToken: string): boolean {
  return crypto.timingSafeEqual(sha256Digest(expectedToken), sha256Digest(candidateToken));
}

function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  const first = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (typeof first !== 'string') return null;
  return BEARER_HEADER_PATTERN.exec(first.trim())?.[1] ?? null;
}

function firstHeaderText(headers: Readonly<Record<string, string | string[] | undefined>>, name: string): string {
  const raw = headers[name];
  return Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
}

function parseWsSubprotocols(rawHeader: string | string[] | undefined): { ok: true; protocols: string[] } | { ok: false } {
  if (rawHeader === undefined) return { ok: true, protocols: [] };
  const combined = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
  const seen = new Set<string>();
  const protocols: string[] = [];
  for (const rawPart of combined.split(',')) {
    const token = rawPart.trim();
    if (token === '' || !WS_SUBPROTOCOL_TOKEN_PATTERN.test(token) || seen.has(token)) return { ok: false };
    seen.add(token);
    protocols.push(token);
  }
  return { ok: true, protocols };
}

function isValidWsUpgradeHeaders(method: string | undefined, headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
  if ((method ?? '').toUpperCase() !== 'GET') return false;
  if (firstHeaderText(headers, 'upgrade').trim().toLowerCase() !== 'websocket') return false;
  if (firstHeaderText(headers, 'sec-websocket-version').trim() !== '13') return false;
  if (!WS_KEY_PATTERN.test(firstHeaderText(headers, 'sec-websocket-key').trim())) return false;
  return parseWsSubprotocols(headers['sec-websocket-protocol']).ok;
}

function normalizedWsClose(code: number, rawReason: Buffer): { code: number | null; reason: string } {
  const isValidCode = Number.isInteger(code) && code >= 1000 && code <= 4999 && !RESERVED_WS_CLOSE_CODES.has(code);
  const clampedReason = truncateUtf8Bytes(rawReason.toString('utf8'), MAX_WS_CLOSE_REASON_BYTES);
  return { code: isValidCode ? code : null, reason: clampedReason };
}

function parseNumericContentLength(raw: string | string[] | undefined): string | null {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof first === 'string' ? first.trim() : '';
  return DIGITS_ONLY_PATTERN.test(trimmed) ? trimmed : null;
}

function normalizeModelHost(rawHost: string): string | null {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed === '' || trimmed.includes('@') || trimmed.includes(':') || trimmed.includes('[')) return null;
  if (IPV4_LITERAL_PATTERN.test(trimmed) || isLoopbackHost(trimmed)) return null;
  return SAFE_HOSTNAME_PATTERN.test(trimmed) ? trimmed : null;
}

function normalizeRequestPath(rawPath: string): string | null {
  if (!rawPath.startsWith('/') || rawPath.startsWith('//') || rawPath.length > 8192) return null;
  const pathOnly = rawPath.split('?')[0] ?? '';
  if (UNSAFE_PATH_PATTERN.test(pathOnly) || /[\r\n\x00]/.test(rawPath)) return null;
  return rawPath;
}

function validateEgressTarget(
  agent: EgressAgentIdType,
  raw: { method: string; host: string; path: string; protocol: 'https' | 'wss' },
): TargetValidation {
  const method = raw.method.trim().toUpperCase();
  if (raw.protocol === 'https' && !ALLOWED_HTTP_METHODS.has(method)) {
    return { ok: false, status: 405, error: `method ${method} is not allowed on remote egress` };
  }
  const host = normalizeModelHost(raw.host);
  if (host === null || !modelHostsOf(agent).includes(host)) {
    return { ok: false, status: 403, error: `host ${raw.host} is not an allowed model host for ${agent}` };
  }
  const cleanPath = normalizeRequestPath(raw.path);
  if (cleanPath === null || !isPathCredentialed(agent, host, cleanPath)) {
    return { ok: false, status: 403, error: `path ${raw.path} is not allowed on ${host} for ${agent}` };
  }
  return { ok: true, target: { method: raw.protocol === 'wss' ? 'GET' : method, host, path: cleanPath, protocol: raw.protocol } };
}

function sanitizeEgressRequestHeaders(
  rawHeaders: Readonly<Record<string, string | string[] | undefined>>,
  { host, bearerToken }: { host: string; bearerToken: string },
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    if (rawValue === undefined) continue;
    const lowerName = rawName.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lowerName) || STRIPPED_REQUEST_PREFIXES.some((prefix) => lowerName.startsWith(prefix))) continue;
    sanitized[lowerName] = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
  }
  sanitized.host = host;
  sanitized.authorization = `Bearer ${bearerToken}`;
  return sanitized;
}

function sanitizeEgressResponseHeaders(
  rawHeaders: Readonly<Record<string, string | string[] | undefined>>,
  { omitContentLength = false }: { omitContentLength?: boolean } = {},
): Record<string, string | string[]> {
  const sanitized: Record<string, string | string[]> = {};
  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    if (rawValue === undefined) continue;
    const lowerName = rawName.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lowerName) || STRIPPED_RESPONSE_PREFIXES.some((prefix) => lowerName.startsWith(prefix))) continue;
    if (omitContentLength && lowerName === 'content-length') continue;
    sanitized[lowerName] = rawValue;
  }
  return sanitized;
}

function isRedirectStatus(statusCode: number | undefined): boolean {
  return typeof statusCode === 'number' && REDIRECT_STATUS_CODES.has(statusCode);
}

function egressGrantIdFromSocketUrl(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const pathname = rawUrl.split(/[?#]/)[0] ?? '';
  const prefix = `${MACHINE_EGRESS_ROUTE}/`;
  if (!pathname.startsWith(prefix) || !pathname.endsWith(MACHINE_EGRESS_SOCKET_SUFFIX)) return null;
  const candidate = pathname.slice(prefix.length, pathname.length - MACHINE_EGRESS_SOCKET_SUFFIX.length);
  return EgressGrantId.safeParse(candidate).success ? candidate : null;
}

function homeEgressBaseUrlOf(remote: { publicHost: string; allowedOrigins?: readonly string[] }, boundRemotePort: number | null): string | null {
  return remotePublicOriginOf(remote, boundRemotePort);
}

function resolveRemoteEgressMode({
  requestedEgress,
  isDialedHand,
  handLocalAgents,
  agentId,
  hasHomeEgressCapability,
}: {
  requestedEgress: SpawnEgress | undefined;
  isDialedHand: boolean;
  handLocalAgents: readonly string[] | null;
  agentId: string;
  hasHomeEgressCapability: boolean;
}): SpawnEgress {
  if (requestedEgress !== undefined) return requestedEgress;
  if (!isDialedHand) return 'machine';
  if ((handLocalAgents ?? []).includes(agentId)) return 'machine';
  return hasHomeEgressCapability ? 'home' : 'machine';
}

function validateEgressOriginUrl(rawUrl: string, expectedHomeOrigin: string | null): { ok: true; origin: string } | { ok: false; error: string } {
  const parsedUrl = URL.parse(rawUrl);
  if (parsedUrl === null || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
    return { ok: false, error: 'egressBaseUrl must be an http or https URL' };
  }
  const hasExtraParts = parsedUrl.username !== '' || parsedUrl.password !== '' || parsedUrl.pathname !== '/' || parsedUrl.search !== '' || parsedUrl.hash !== '';
  if (hasExtraParts) return { ok: false, error: 'egressBaseUrl must be a plain origin with no path, query, or credentials' };
  if (expectedHomeOrigin !== null && parsedUrl.origin !== expectedHomeOrigin) {
    return { ok: false, error: 'egressBaseUrl must match the connected home origin' };
  }
  return { ok: true, origin: parsedUrl.origin };
}

function validatePlaceholderAuthJson(agent: EgressAgentIdType, placeholderAuthJson: string | null): string | null {
  if (agent === 'claude-code' && placeholderAuthJson !== null) return 'claude-code egress grant does not accept placeholderAuthJson';
  if (placeholderAuthJson === null) return null;
  if (Buffer.byteLength(placeholderAuthJson, 'utf8') > REMOTE_EGRESS_WIRE_PROFILE.placeholderAuthMaxBytes) return 'placeholderAuthJson exceeds size cap';
  try {
    const parsed: unknown = JSON.parse(placeholderAuthJson);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? null : 'placeholderAuthJson must be a JSON object';
  } catch {
    return 'placeholderAuthJson must be valid JSON';
  }
}

function validateReceivedEgressGrant(grant: MachineEgressGrant, expectedHomeOrigin: string | null): { ok: true; allowedHosts: readonly string[]; origin: string } | { ok: false; error: string } {
  const effectiveUrl = grant.egressBaseUrl ?? expectedHomeOrigin;
  if (effectiveUrl === null) return { ok: false, error: 'egressBaseUrl is required when no connected home origin exists' };
  const checkedOrigin = validateEgressOriginUrl(effectiveUrl, expectedHomeOrigin);
  if (!checkedOrigin.ok) return checkedOrigin;
  const agentHosts = modelHostsOf(grant.agent);
  const allowedHosts = [...new Set(grant.hosts.filter((host) => agentHosts.includes(host)))];
  if (allowedHosts.length === 0) return { ok: false, error: `egress grant contains no allowed model hosts for ${grant.agent}` };
  const authError = validatePlaceholderAuthJson(grant.agent, grant.placeholderAuthJson);
  if (authError !== null) return { ok: false, error: authError };
  return { ok: true, allowedHosts, origin: checkedOrigin.origin };
}

function parseValidPort(rawPort: string): number | null {
  if (!/^\d{1,5}$/.test(rawPort)) return null;
  const port = Number(rawPort);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function parseConnectAuthority(rawAuthority: string): { host: string; port: number } | null {
  const trimmed = rawAuthority.trim();
  if (trimmed === '' || trimmed.includes('/') || trimmed.includes('@')) return null;
  if (trimmed.startsWith('[')) {
    const closeAt = trimmed.indexOf(']');
    if (closeAt <= 1 || trimmed[closeAt + 1] !== ':') return null;
    const port = parseValidPort(trimmed.slice(closeAt + 2));
    return port === null ? null : { host: trimmed.slice(1, closeAt), port };
  }
  const colonAt = trimmed.lastIndexOf(':');
  if (colonAt <= 0) return null;
  const host = trimmed.slice(0, colonAt).toLowerCase();
  const port = parseValidPort(trimmed.slice(colonAt + 1));
  return host === '' || host.includes(':') || port === null ? null : { host, port };
}

export {
  egressGrantIdFromSocketUrl,
  extractBearerToken,
  homeEgressBaseUrlOf,
  isEgressAgentId,
  isMatchingGrantToken,
  isRedirectStatus,
  isValidWsUpgradeHeaders,
  nextEgressGrantState,
  normalizedWsClose,
  parseConnectAuthority,
  parseNumericContentLength,
  parseWsSubprotocols,
  peerSupportsHomeEgress,
  resolveRemoteEgressMode,
  sanitizeEgressRequestHeaders,
  sanitizeEgressResponseHeaders,
  validateEgressTarget,
  validateReceivedEgressGrant,
};
export type { EgressGrantEvent, EgressGrantState, ValidatedEgressTarget };
