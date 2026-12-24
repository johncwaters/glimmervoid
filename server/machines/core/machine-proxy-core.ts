import crypto from 'node:crypto';
import { LINKED_FRAME_KEY_SOURCE, LINKED_FRAME_SCOPE_SEGMENTS, MACHINE_FEED_ROUTE, MACHINE_INFO_ROUTE } from '../../../shared/contracts/machines.ts';
import { FRAME_OPEN_ROUTE, FRAME_ROUTE } from '../../../shared/contracts/whiteboard.ts';
import { frameKeyOf, isFrameKeyRight, isViewerAllowed } from '../../core/frame-capability-core.ts';
import type { FrameViewer } from '../../core/frame-capability-core.ts';
import { headersWithPath, UPSTREAM_HEADERS_DROPPED } from '../../core/preview-proxy-core.ts';
import { PAIR_PATH_PREFIX } from '../../core/request-trust.ts';
import type { RequestTrust } from '../../core/request-trust.ts';

type HeaderRecord = Record<string, string | string[] | undefined>;
type NestedScope = readonly string[];

interface MachineRequest {
  url: string;
  listener: RequestTrust;
  isOwner: boolean;
  isUpgrade: boolean;
  fetchMode: string | undefined;
  fetchDest: string | undefined;
}

interface MachineProxyDependencies {
  secretOf: (machineId: string) => Buffer | null;
  isDeviceTrusted: (deviceId: string) => boolean;
}

interface ViewedMachine {
  machineId: string;
  viewer: FrameViewer;
}

interface MachineForwardPlan extends ViewedMachine {
  upstreamPath: string;
  search: string;
  nestedScope: NestedScope | null;
  mustRedirectToFrame: boolean;
}

interface PagePathRewrite {
  machinePath: string;
  framedPath: string;
}

type MachineProxyDecision =
  | { action: 'not-a-machine-path' }
  | { action: 'refuse' }
  | { action: 'redirect'; location: string }
  | { action: 'forward'; plan: MachineForwardPlan };

const DASHBOARD_SCOPE = 'machines';
const NESTED_SCOPE = 'machine-pages';
const LOCAL_VIEWER = 'local';
const FRAME_ROOT = FRAME_ROUTE.slice(1);
const MACHINE_PATH_PATTERN = new RegExp(`^${FRAME_ROUTE}/([^/?]+)/(${DASHBOARD_SCOPE}|${NESTED_SCOPE})(?:/([^/?]+)/([^/?]+)(/[^?]*))?(\\?.*)?$`);
const NESTED_PATH_PATTERN = new RegExp(`^/(${LINKED_FRAME_KEY_SOURCE}(?:/[^/]+){${LINKED_FRAME_SCOPE_SEGMENTS}})(/.*)$`);
const REFUSED_ROOTS: ReadonlySet<string> = new Set([PAIR_PATH_PREFIX, MACHINE_INFO_ROUTE, MACHINE_FEED_ROUTE].map((route) => route.split('/')[1] ?? ''));
const REFUSED_FRAME_FAMILIES: ReadonlySet<string> = new Set([DASHBOARD_SCOPE, NESTED_SCOPE]);
const MAX_DECODE_ROUNDS = 8;
const FIRST_PRINTABLE_CODE = 0x20;
const PARTIAL_OR_BODILESS_STATUSES: ReadonlySet<number> = new Set([204, 206, 304]);
const REWRITTEN_CONTENT_TYPE = /^(?:text\/[^;\s]+|image\/svg\+xml|application\/(?:(?:x-)?javascript|json|manifest\+json|xhtml\+xml))\s*(?:;|$)/i;
const SUBRESOURCE_MODES: ReadonlySet<string> = new Set(['cors', 'no-cors', 'same-origin']);
const SUBRESOURCE_DESTS: ReadonlySet<string> = new Set(['audio', 'empty', 'image', 'track', 'video']);
const REFUSED: MachineProxyDecision = { action: 'refuse' };

const OPAQUE_ORIGIN = 'null';
const MACHINE_CONTENT_POLICY = 'sandbox allow-scripts allow-forms allow-downloads';
const MACHINE_RESPONSE_HEADERS_DROPPED: ReadonlySet<string> = new Set([
  ...UPSTREAM_HEADERS_DROPPED,
  'access-control-allow-headers', 'access-control-allow-methods', 'access-control-expose-headers', 'access-control-max-age',
  'alt-svc', 'content-location', 'location', 'nel', 'proxy-authenticate', 'refresh', 'report-to', 'reporting-endpoints', 'service-worker-allowed', 'www-authenticate',
]);
const BROWSER_HEADERS_WITHHELD: ReadonlySet<string> = new Set(['authorization', 'cookie', 'forwarded', 'proxy-authorization', 'referer', 'via', 'x-real-ip']);
const PROXY_HEADER_PREFIXES = ['x-forwarded-', 'tailscale-'];
const GLIMMERVOID_HEADER_PREFIX = 'x-glimmervoid-';
const MACHINE_KEY_SEAL_NAME = 'machine-key-seal';
const SAME_SEAL_EVERY_TIME_CIPHER = 'aes-256-ecb';

function viewerSegmentOf(viewer: FrameViewer): string {
  return viewer.kind === 'local' ? LOCAL_VIEWER : viewer.deviceId;
}

function dashboardScopeOf({ machineId, viewer }: ViewedMachine): string[] {
  return [DASHBOARD_SCOPE, machineId, viewerSegmentOf(viewer)];
}

function machineKeySealOf(secret: Buffer, direction: 'sealed' | 'unsealed', key: string): string {
  const sealKey = crypto.createHmac('sha256', secret).update(MACHINE_KEY_SEAL_NAME).digest();
  const cipher = direction === 'sealed' ? crypto.createCipheriv(SAME_SEAL_EVERY_TIME_CIPHER, sealKey, null) : crypto.createDecipheriv(SAME_SEAL_EVERY_TIME_CIPHER, sealKey, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(Buffer.from(key, 'hex')), cipher.final()]).toString('hex');
}

function nestedPageScopeOf(secret: Buffer, { machineId, viewer }: ViewedMachine, [machineKey = '', ...frameScope]: NestedScope): string[] {
  return [NESTED_SCOPE, machineId, viewerSegmentOf(viewer), machineKeySealOf(secret, 'sealed', machineKey), ...frameScope];
}

function keyedPathOf(secret: Buffer, scope: readonly string[], restPath: string): string {
  return `${FRAME_ROUTE}/${frameKeyOf(secret, scope)}/${scope.join('/')}${restPath}`;
}

function machineFramePath(secret: Buffer, machineId: string, viewer: FrameViewer): string {
  return keyedPathOf(secret, dashboardScopeOf({ machineId, viewer }), '/');
}

function decodedOnce(pathText: string): string | null {
  try {
    return decodeURIComponent(pathText);
  } catch {
    return null;
  }
}

function hasControlCharacterOrBackslash(text: string): boolean {
  return text.includes('\\') || [...text].some((character) => (character.codePointAt(0) ?? 0) < FIRST_PRINTABLE_CODE);
}

function isLayerForwardable(layer: string): boolean {
  if (hasControlCharacterOrBackslash(layer)) return false;
  const segments = layer.split('/').map((segment) => segment.trim().toLowerCase()).filter((segment) => segment !== '');
  if (segments.some((segment) => segment === '.' || segment === '..')) return false;
  const [root = '', , frameFamily = ''] = segments.map((segment) => segment.split(/[?#;]/)[0] ?? '');
  if (REFUSED_ROOTS.has(root)) return false;
  return root !== FRAME_ROOT || !REFUSED_FRAME_FAMILIES.has(frameFamily);
}

function isUpstreamPathForwardable(rawPath: string): boolean {
  if (rawPath.startsWith('//') || rawPath.includes('#')) return false;
  let layer = rawPath;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    if (!isLayerForwardable(layer)) return false;
    const decoded = decodedOnce(layer);
    if (decoded === null) return round > 0;
    if (decoded === layer) return true;
    layer = decoded;
  }
  return false;
}

function nestedFrameOf(upstreamPath: string): { scope: NestedScope; restPath: string } | null {
  if (!upstreamPath.startsWith(`${FRAME_ROUTE}/`) || !isUpstreamPathForwardable(upstreamPath)) return null;
  const [, scopePath, restPath] = NESTED_PATH_PATTERN.exec(upstreamPath.slice(FRAME_ROUTE.length)) ?? [];
  return scopePath === undefined || restPath === undefined ? null : { scope: scopePath.split('/'), restPath };
}

function nestedPagePathOf(secret: Buffer, viewed: ViewedMachine, upstreamPath: string): string | null {
  const frame = nestedFrameOf(upstreamPath);
  return frame === null ? null : keyedPathOf(secret, nestedPageScopeOf(secret, viewed, frame.scope), frame.restPath);
}

function decideNestedRequest(secret: Buffer, offeredKey: string, viewed: ViewedMachine, innerPath: string, search: string): MachineProxyDecision {
  const shownFrame = nestedFrameOf(`${FRAME_ROUTE}${innerPath}`);
  if (shownFrame === null) return REFUSED;
  const [sealedKey = '', ...frameScope] = shownFrame.scope;
  const nestedScope = [machineKeySealOf(secret, 'unsealed', sealedKey), ...frameScope];
  if (!isFrameKeyRight(secret, offeredKey, nestedPageScopeOf(secret, viewed, nestedScope))) return REFUSED;
  return { action: 'forward', plan: { ...viewed, upstreamPath: `${FRAME_ROUTE}/${nestedScope.join('/')}${shownFrame.restPath}`, search, nestedScope, mustRedirectToFrame: false } };
}

function isSubresourceRequest(fetchMode: string, fetchDest: string): boolean {
  return SUBRESOURCE_MODES.has(fetchMode) && SUBRESOURCE_DESTS.has(fetchDest);
}

function decideDashboardRequest(secret: Buffer, request: MachineRequest, viewed: ViewedMachine, upstreamPath: string, search: string): MachineProxyDecision {
  if (!isUpstreamPathForwardable(upstreamPath)) return REFUSED;
  const plan: MachineForwardPlan = { ...viewed, upstreamPath, search, nestedScope: null, mustRedirectToFrame: false };
  const isOpenRoute = upstreamPath.startsWith(`${FRAME_OPEN_ROUTE}/`);
  if (request.isUpgrade) return isOpenRoute ? REFUSED : { action: 'forward', plan };
  if (request.fetchMode === undefined || request.fetchDest === undefined) return REFUSED;
  if (isOpenRoute) return { action: 'forward', plan: { ...plan, mustRedirectToFrame: true } };
  if (isSubresourceRequest(request.fetchMode, request.fetchDest)) return { action: 'forward', plan };
  const nestedPagePath = nestedPagePathOf(secret, viewed, upstreamPath);
  return nestedPagePath === null ? REFUSED : { action: 'redirect', location: `${nestedPagePath}${search}` };
}

function decideMachineProxy(request: MachineRequest, { secretOf, isDeviceTrusted }: MachineProxyDependencies): MachineProxyDecision {
  const matched = MACHINE_PATH_PATTERN.exec(request.url);
  if (matched === null) return { action: 'not-a-machine-path' };
  const [, offeredKey, scopeName, machineId, viewerSegment, innerPath, search = ''] = matched;
  if (offeredKey === undefined || machineId === undefined || viewerSegment === undefined || innerPath === undefined) return REFUSED;
  const secret = secretOf(machineId);
  const viewer: FrameViewer = viewerSegment === LOCAL_VIEWER ? { kind: 'local' } : { kind: 'device', deviceId: viewerSegment };
  if (secret === null || !isViewerAllowed(viewer, request, isDeviceTrusted)) return REFUSED;
  const viewed = { machineId, viewer };
  if (scopeName === NESTED_SCOPE) return decideNestedRequest(secret, offeredKey, viewed, innerPath, search);
  if (!isFrameKeyRight(secret, offeredKey, dashboardScopeOf(viewed))) return REFUSED;
  return decideDashboardRequest(secret, request, viewed, innerPath, search);
}

function isWithheldFromMachine(headerName: string, { nestedScope }: Pick<MachineForwardPlan, 'nestedScope'>): boolean {
  const name = headerName.toLowerCase();
  if (BROWSER_HEADERS_WITHHELD.has(name) || PROXY_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return nestedScope !== null && (name === 'accept-encoding' || name.startsWith(GLIMMERVOID_HEADER_PREFIX));
}

function nestedPathRewriteOf(secret: Buffer, plan: MachineForwardPlan): PagePathRewrite | null {
  const { nestedScope } = plan;
  if (nestedScope === null) return null;
  return { machinePath: `${FRAME_ROUTE}/${nestedScope.join('/')}`, framedPath: keyedPathOf(secret, nestedPageScopeOf(secret, plan, nestedScope), '') };
}

function forwardedLocation(secret: Buffer, plan: MachineForwardPlan, machineOrigin: string, location: string | undefined): string | null {
  const target = location === undefined ? null : URL.parse(location, `${machineOrigin}${plan.upstreamPath}`);
  if (target === null || target.origin !== machineOrigin) return null;
  const pathRewrite = nestedPathRewriteOf(secret, plan);
  const machineSuffix = `${target.search}${target.hash}`;
  const suffix = pathRewrite === null ? machineSuffix : machineSuffix.replaceAll(pathRewrite.machinePath, pathRewrite.framedPath);
  const isScopeLeft = plan.nestedScope !== null && nestedFrameOf(target.pathname)?.scope.join('/') !== plan.nestedScope.join('/');
  const nestedPagePath = isScopeLeft ? null : nestedPagePathOf(secret, plan, target.pathname);
  if (nestedPagePath !== null) return `${nestedPagePath}${suffix}`;
  const staysOnDashboard = plan.nestedScope === null && !plan.mustRedirectToFrame && !target.pathname.startsWith(`${FRAME_ROUTE}/`);
  return staysOnDashboard ? `${machineFramePath(secret, plan.machineId, plan.viewer).slice(0, -1)}${target.pathname}${suffix}` : null;
}

function isWholePlainTextPage(headers: HeaderRecord, statusCode: number | undefined): boolean {
  const isPlainText = REWRITTEN_CONTENT_TYPE.test(String(headers['content-type'] ?? '')) && /^(?:identity)?$/i.test(String(headers['content-encoding'] ?? ''));
  return isPlainText && !PARTIAL_OR_BODILESS_STATUSES.has(statusCode ?? 0);
}

function pagePathRewriteOf(secret: Buffer, plan: MachineForwardPlan, headers: HeaderRecord, statusCode: number | undefined): PagePathRewrite | null {
  return isWholePlainTextPage(headers, statusCode) ? nestedPathRewriteOf(secret, plan) : null;
}

function framablePolicyOf(policyHeader: string | string[] | undefined): string {
  return [policyHeader ?? ''].flat().join(',').split(',')
    .map((policy) => policy.split(';').filter((directive) => !/^\s*(?:frame-ancestors(?:\s|$)|$)/i.test(directive)).join(';').trim())
    .filter((policy) => policy !== '')
    .join(', ');
}

function opaqueOriginHeaders(requestOrigin: string | undefined): HeaderRecord {
  return requestOrigin === OPAQUE_ORIGIN ? { 'access-control-allow-origin': OPAQUE_ORIGIN, vary: 'Origin' } : { vary: 'Origin' };
}

function machineResponseHeaders(headers: HeaderRecord, requestOrigin: string | undefined, location: string | null, pathRewrite: PagePathRewrite | null = null): HeaderRecord {
  const relayed = Object.fromEntries(Object.entries(headers).filter(([name]) => !MACHINE_RESPONSE_HEADERS_DROPPED.has(name.toLowerCase())));
  const kept = pathRewrite === null ? relayed : headersWithPath(relayed, pathRewrite.machinePath, pathRewrite.framedPath);
  const machinePolicy = framablePolicyOf(headers['content-security-policy']);
  return {
    ...kept,
    ...(location === null ? {} : { location }),
    'content-security-policy': machinePolicy === '' ? MACHINE_CONTENT_POLICY : [machinePolicy, MACHINE_CONTENT_POLICY],
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...opaqueOriginHeaders(requestOrigin),
  };
}

function preflightAnswerOf({ method, headers }: { method?: string; headers: HeaderRecord }): HeaderRecord | null {
  const requestedMethod = headers['access-control-request-method'];
  if (method !== 'OPTIONS' || headers.origin !== OPAQUE_ORIGIN || requestedMethod === undefined) return null;
  return { ...opaqueOriginHeaders(OPAQUE_ORIGIN), 'access-control-allow-methods': requestedMethod, 'access-control-allow-headers': headers['access-control-request-headers'] ?? '' };
}

export { decideMachineProxy, forwardedLocation, isWholePlainTextPage, isWithheldFromMachine, machineFramePath, machineResponseHeaders, nestedPathRewriteOf, pagePathRewriteOf, preflightAnswerOf };
export type { HeaderRecord, MachineForwardPlan, PagePathRewrite };
