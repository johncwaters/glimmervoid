import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { nextBackoffMs } from '../../shared/backoff.ts';
import { DEVICE_PAIRING_PATH, NUDGES_PATH, OWNER_LINK_PATH, WATCHER_PATH_PREFIX } from '../../shared/contracts/watcher-link.ts';
import type { AwakeEvent, DoormanFailureKind, DoormanTenant, DoormanTenantTable } from '../../shared/contracts/doorman.ts';
import type { AwakeUsage } from '../../shared/contracts/watcher-link.ts';

type DoormanRoute =
  | { kind: 'watcher'; tenant: DoormanTenant }
  | { kind: 'forward'; tenant: DoormanTenant }
  | { kind: 'edge'; tenant: DoormanTenant; edgeAction: EdgeAction | null }
  | { kind: 'github-webhook' }
  | { kind: 'refuse'; status: 404 | 421 };

type EdgeAction = 'sign-in' | 'open';

type MeterTotal = { periodStartMs: number; closedAwakeMs: number; openSinceMs: number | null };

type ForwardState = 'answering' | 'waking' | 'unreachable';
type ForwardEvent = 'connectFailed' | 'connected' | 'holdTimedOut' | 'cooldownPassedAndRequest' | 'hostStopped';
type GceWakeAction = 'resume' | 'start';
type WakePageState = { phase: 'waking'; elapsedMs: number; didLastWakeFail: boolean; isColdStart: boolean } | { phase: 'holding'; retryInMs: number | null };

const FORWARD_TRANSITIONS: Readonly<Record<ForwardState, Partial<Record<ForwardEvent, ForwardState>>>> = Object.freeze({
  answering: { connectFailed: 'waking', hostStopped: 'unreachable' },
  waking: { connected: 'answering', holdTimedOut: 'unreachable' },
  unreachable: { cooldownPassedAndRequest: 'waking', connected: 'answering' },
});

const MS_PER_HOUR = 3_600_000;

const GCE_WAKE_ACTION_BY_STATUS: Readonly<Record<string, GceWakeAction>> = Object.freeze({ SUSPENDED: 'resume', TERMINATED: 'start', STOPPED: 'start' });
const GCE_STOCKOUT_ERROR_CODES: ReadonlySet<string> = new Set(['ZONE_RESOURCE_POOL_EXHAUSTED', 'ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS', 'REGION_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS', 'POOL_CAPACITY_INSUFFICIENT']);
const TENANT_MACHINE_TYPE_LADDER: readonly string[] = Object.freeze(['n2d-standard-2', 't2d-standard-2', 'n2-standard-2', 'e2-standard-2']);
const GCE_SETTLING_STATUSES: ReadonlySet<string> = new Set(['SUSPENDING', 'STOPPING', 'PENDING_STOP', 'PROVISIONING', 'STAGING', 'DEPROVISIONING', 'PENDING']);

const EDGE_PATH_PREFIX = '/doorman/';
const EDGE_ACTIONS_BY_PATH: ReadonlyMap<string, EdgeAction> = new Map([['/doorman/sign-in', 'sign-in'], ['/doorman/open', 'open']]);

const TAILSCALE_HEADER_PREFIX = 'tailscale-';
const FORWARDED_HEADER_NAMES = Object.freeze(['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-port', 'x-forwarded-proto']);

function hostnameOf(hostHeader: string | undefined): string | null {
  if (hostHeader === undefined || hostHeader === '') return null;
  const parsedHost = URL.parse(`http://${hostHeader}`);
  return parsedHost === null ? null : parsedHost.hostname.toLowerCase();
}

const HOOKS_HOST_LABEL = 'hooks';
const GITHUB_WEBHOOK_PATH = '/github';

function tenantFor(table: DoormanTenantTable, hostHeader: string | undefined): DoormanTenant | null {
  if (table.tenantDomain === null) return table.tenants[0] ?? null;
  const hostname = hostnameOf(hostHeader);
  const tenantSuffix = `.${table.tenantDomain}`;
  if (hostname === null || !hostname.endsWith(tenantSuffix)) return null;
  const slug = hostname.slice(0, -tenantSuffix.length);
  return table.tenants.find((tenant) => tenant.slug === slug) ?? null;
}

function isHooksHost(table: DoormanTenantTable, hostHeader: string | undefined): boolean {
  return table.tenantDomain !== null && hostnameOf(hostHeader) === `${HOOKS_HOST_LABEL}.${table.tenantDomain}`;
}

function routeRequest(table: DoormanTenantTable, hostHeader: string | undefined, pathname: string): DoormanRoute {
  if (isHooksHost(table, hostHeader)) return pathname === GITHUB_WEBHOOK_PATH ? { kind: 'github-webhook' } : { kind: 'refuse', status: 404 };
  const tenant = tenantFor(table, hostHeader);
  if (tenant === null) return { kind: 'refuse', status: 421 };
  if (pathname === NUDGES_PATH || pathname === DEVICE_PAIRING_PATH || pathname === OWNER_LINK_PATH) return { kind: 'refuse', status: 404 };
  if (pathname.startsWith(WATCHER_PATH_PREFIX)) return { kind: 'watcher', tenant };
  if (pathname.startsWith(EDGE_PATH_PREFIX)) return { kind: 'edge', tenant, edgeAction: EDGE_ACTIONS_BY_PATH.get(pathname) ?? null };
  return { kind: 'forward', tenant };
}

function nextForwardState(state: ForwardState, event: ForwardEvent): ForwardState {
  return FORWARD_TRANSITIONS[state][event] ?? state;
}

function isWakeAllowed(lastWakeAtMs: number | null, nowMs: number, wakeCooldownMs: number): boolean {
  return lastWakeAtMs === null || nowMs - lastWakeAtMs >= wakeCooldownMs;
}

function wakePageState({ isWakeInFlight, isColdStart, didLastWakeFail, lastWakeAtMs, nowMs, wakeCooldownMs }: { isWakeInFlight: boolean; isColdStart: boolean; didLastWakeFail: boolean; lastWakeAtMs: number | null; nowMs: number; wakeCooldownMs: number }): WakePageState {
  if (isWakeInFlight) return { phase: 'waking', elapsedMs: Math.max(0, nowMs - (lastWakeAtMs ?? nowMs)), didLastWakeFail, isColdStart };
  if (lastWakeAtMs === null || isWakeAllowed(lastWakeAtMs, nowMs, wakeCooldownMs)) return { phase: 'holding', retryInMs: null };
  return { phase: 'holding', retryInMs: wakeCooldownMs - (nowMs - lastWakeAtMs) };
}

function gceWakeAction(status: string): GceWakeAction | null {
  return GCE_WAKE_ACTION_BY_STATUS[status] ?? null;
}

function isGceSettling(status: string): boolean {
  return GCE_SETTLING_STATUSES.has(status);
}

function isGceStockout(errorCodes: readonly string[]): boolean {
  return errorCodes.length > 0 && errorCodes.every((errorCode) => GCE_STOCKOUT_ERROR_CODES.has(errorCode));
}

function machineTypesToTry(currentMachineType: string): string[] {
  if (!TENANT_MACHINE_TYPE_LADDER.includes(currentMachineType)) return [currentMachineType];
  return [currentMachineType, ...TENANT_MACHINE_TYPE_LADDER.filter((machineType) => machineType !== currentMachineType)];
}

function recentEdgeWakeTimes(edgeWakeTimesMs: readonly number[], nowMs: number): number[] {
  return edgeWakeTimesMs.filter((wokeAtMs) => nowMs - wokeAtMs < MS_PER_HOUR);
}

function edgeWakeRetryAfterMs(recentWakeTimesMs: readonly number[], nowMs: number, maxEdgeWakesPerHour: number): number | null {
  if (recentWakeTimesMs.length < maxEdgeWakesPerHour) return null;
  const slotFreedByMs = recentWakeTimesMs[recentWakeTimesMs.length - maxEdgeWakesPerHour] ?? nowMs;
  return Math.max(1000, slotFreedByMs + MS_PER_HOUR - nowMs);
}

function wantsWakingPage(method: string | undefined, acceptHeader: string | undefined): boolean {
  return method === 'GET' && acceptHeader !== undefined && acceptHeader.includes('text/html');
}

const PAIR_PATH_PREFIX = '/pair/';

function isDevicePairingWanted(method: string | undefined, acceptHeader: string | undefined, pathname: string): boolean {
  return wantsWakingPage(method, acceptHeader) && !pathname.startsWith(PAIR_PATH_PREFIX);
}

function headersAtEdge(headers: IncomingHttpHeaders, isBehindTlsEdge: boolean): IncomingHttpHeaders {
  const withoutIdentity = Object.fromEntries(Object.entries(headers).filter(([name]) => !name.startsWith(TAILSCALE_HEADER_PREFIX)));
  if (isBehindTlsEdge) return withoutIdentity;
  const edgeHeaders = Object.fromEntries(Object.entries(withoutIdentity).filter(([name]) => !FORWARDED_HEADER_NAMES.includes(name)));
  return { ...edgeHeaders, 'x-forwarded-proto': 'http' };
}

function isConnectFailure(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
  return code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT';
}

const INSTALLATION_TOKEN_PERMISSIONS = Object.freeze({
  actions: 'read',
  checks: 'read',
  contents: 'read',
  issues: 'read',
  metadata: 'read',
  pull_requests: 'read',
  statuses: 'read',
});
const REACHABILITY_TOKEN_PERMISSIONS = Object.freeze({ metadata: 'read' });
const JWT_BACKDATE_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 540;
const TOKEN_REFRESH_LEAD_MS = 10 * 60_000;
const SERVER_TOKEN_MIN_LIFE_MS = 40 * 60_000;
const MINT_RETRY_BASE_MS = 60_000;
const MINT_RETRY_MAX_MS = 10 * 60_000;

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function githubAppJwt(clientId: string, privateKey: crypto.KeyObject, nowMs: number): string {
  const issuedAtSeconds = Math.floor(nowMs / 1000) - JWT_BACKDATE_SECONDS;
  const signedPart = `${base64UrlJson({ alg: 'RS256', typ: 'JWT' })}.${base64UrlJson({ iat: issuedAtSeconds, exp: issuedAtSeconds + JWT_BACKDATE_SECONDS + JWT_LIFETIME_SECONDS, iss: clientId })}`;
  return `${signedPart}.${crypto.sign('sha256', Buffer.from(signedPart), privateKey).toString('base64url')}`;
}

function installationTokenRequestBody(repositories: readonly string[]): string {
  return JSON.stringify({ repositories, permissions: INSTALLATION_TOKEN_PERMISSIONS });
}

function reachabilityTokenRequestBody(): string {
  return JSON.stringify({ permissions: REACHABILITY_TOKEN_PERMISSIONS });
}

function reachableSubset(boundRepositories: readonly string[], reachableRepositories: ReadonlySet<string>): { kept: string[]; dropped: string[] } {
  return {
    kept: boundRepositories.filter((name) => reachableRepositories.has(name)),
    dropped: boundRepositories.filter((name) => !reachableRepositories.has(name)),
  };
}

function tokenRefreshDelayMs(expiresAtMs: number, nowMs: number): number {
  return Math.max(0, expiresAtMs - TOKEN_REFRESH_LEAD_MS - nowMs);
}

function isTokenFreshForServer(expiresAtMs: number, nowMs: number): boolean {
  return expiresAtMs - nowMs >= SERVER_TOKEN_MIN_LIFE_MS;
}

function mintRetryDelayMs(attempt: number, retryAfterMs: number | null): number {
  return Math.max(retryAfterMs ?? 0, nextBackoffMs({ attempt, baseMs: MINT_RETRY_BASE_MS, maxMs: MINT_RETRY_MAX_MS, jitter: 'none' }));
}

function monthStartMs(atMs: number): number {
  const at = new Date(atMs);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1);
}

function nextMonthStartMs(atMs: number): number {
  const at = new Date(atMs);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1);
}

function emptyMeterTotal(nowMs: number): MeterTotal {
  return { periodStartMs: monthStartMs(nowMs), closedAwakeMs: 0, openSinceMs: null };
}

function rolledTo(total: MeterTotal, atMs: number): MeterTotal {
  if (atMs < nextMonthStartMs(total.periodStartMs)) return total;
  const periodStartMs = monthStartMs(atMs);
  return { periodStartMs, closedAwakeMs: 0, openSinceMs: total.openSinceMs === null ? null : periodStartMs };
}

function foldAwakeEvent(total: MeterTotal, awakeEvent: AwakeEvent): MeterTotal {
  const atMs = Date.parse(awakeEvent.at);
  const rolled = rolledTo(total, atMs);
  if (awakeEvent.event !== 'slept') return { ...rolled, openSinceMs: rolled.openSinceMs ?? atMs };
  if (rolled.openSinceMs === null) return rolled;
  return { ...rolled, closedAwakeMs: rolled.closedAwakeMs + Math.max(0, atMs - rolled.openSinceMs), openSinceMs: null };
}

function isMeteredAwake(total: MeterTotal): boolean {
  return total.openSinceMs !== null;
}

function awakeUsageAt(total: MeterTotal, awakeHoursPerMonth: number | null, nowMs: number): AwakeUsage {
  const rolled = rolledTo(total, nowMs);
  const openAwakeMs = rolled.openSinceMs === null ? 0 : Math.max(0, nowMs - rolled.openSinceMs);
  return {
    usedMs: Math.min(Number.MAX_SAFE_INTEGER, rolled.closedAwakeMs + openAwakeMs),
    capMs: awakeHoursPerMonth === null ? null : Math.ceil(awakeHoursPerMonth * MS_PER_HOUR),
    periodStartAt: new Date(rolled.periodStartMs).toISOString(),
    periodEndsAt: new Date(nextMonthStartMs(rolled.periodStartMs)).toISOString(),
  };
}

function isOverCap(usage: AwakeUsage): boolean {
  return usage.capMs !== null && usage.usedMs >= usage.capMs;
}

function doormanFailureLine(kind: DoormanFailureKind, message: string): string {
  return `[doorman] kind=${kind} ${message}`;
}

export { awakeUsageAt, doormanFailureLine, edgeWakeRetryAfterMs, emptyMeterTotal, foldAwakeEvent, gceWakeAction, githubAppJwt, isGceStockout, machineTypesToTry, headersAtEdge, installationTokenRequestBody, isConnectFailure, isDevicePairingWanted, isGceSettling, isMeteredAwake, isOverCap, isTokenFreshForServer, isWakeAllowed, mintRetryDelayMs, nextForwardState, reachabilityTokenRequestBody, reachableSubset, recentEdgeWakeTimes, routeRequest, tokenRefreshDelayMs, wakePageState, wantsWakingPage };
export type { DoormanRoute, EdgeAction, ForwardState, GceWakeAction, MeterTotal, WakePageState };
