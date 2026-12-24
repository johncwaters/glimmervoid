import { PAGE_TOKEN_HEADER } from '../../shared/contracts/machines.ts';
import { FRAME_OPEN_ROUTE, FRAME_ROUTE } from '../../shared/contracts/whiteboard.ts';
import { frameKeyOf, viewerFrameKeyOf, viewerOfFrameKey } from './frame-capability-core.ts';
import type { FrameViewer } from './frame-capability-core.ts';
import type { RequestTrust } from './request-trust.ts';
import { offsetAfterPagePrelude } from './shown-files-core.ts';

const PREVIEW_SCOPE_NAME = 'previews';
const PREVIEW_TARGET_SOURCE = `${PREVIEW_SCOPE_NAME}/([A-Za-z0-9-]{1,64})/([1-9][0-9]{0,4})`;
const PREVIEW_PATH_PATTERN = new RegExp(`^${FRAME_ROUTE}/([^/?]+)/${PREVIEW_TARGET_SOURCE}(?:[/?]|$)`);
const PREVIEW_OPEN_PATTERN = new RegExp(`^${FRAME_OPEN_ROUTE}/${PREVIEW_TARGET_SOURCE}((?:[/?].*)?)$`);

type PreviewTarget = { sessionId: string; port: number };
export type ViewedPreview = PreviewTarget & { viewer: FrameViewer };
export type PreviewPathRewrite = { appPath: string; viewerPath: string };
type HeaderRecord = Record<string, string | string[] | undefined>;

const PREVIEW_CONTENT_POLICY = 'sandbox allow-scripts allow-forms';
export const PREVIEW_SHARED_WORKER_SHIM: Buffer = Buffer.from("<script>try{Object.defineProperty(window,'SharedWorker',{value:undefined,configurable:true,writable:true})}catch(e){}</script>");

const OPAQUE_ORIGIN = 'null';
export const UPSTREAM_HEADERS_DROPPED: readonly string[] = ['access-control-allow-origin', 'access-control-allow-credentials', 'content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'set-cookie', 'clear-site-data', 'strict-transport-security'];
export const PREVIEW_PREFIX_HEADER = 'x-forwarded-prefix';
export const OPERATOR_HEADERS_DROPPED: readonly string[] = ['cookie', 'authorization', PAGE_TOKEN_HEADER];

function previewScopeOf({ sessionId, port }: PreviewTarget): string[] {
  return [PREVIEW_SCOPE_NAME, sessionId, String(port)];
}

export function previewBasePath(secret: Buffer, target: PreviewTarget): string {
  const scope = previewScopeOf(target);
  return `${FRAME_ROUTE}/${frameKeyOf(secret, scope)}/${scope.join('/')}/`;
}

function viewerPreviewPath(secret: Buffer, target: PreviewTarget, viewer: FrameViewer): string | null {
  const scope = previewScopeOf(target);
  const key = viewerFrameKeyOf(secret, scope, viewer);
  return key === null ? null : `${FRAME_ROUTE}/${key}/${scope.join('/')}`;
}

export function previewOpenPath(target: PreviewTarget): string {
  return `${FRAME_OPEN_ROUTE}/${previewScopeOf(target).join('/')}/`;
}

export function openedPreviewUrl(secret: Buffer, requestUrl: string, viewer: FrameViewer): string | null {
  const [, sessionId, portText, restUrl] = PREVIEW_OPEN_PATTERN.exec(requestUrl) ?? [];
  if (sessionId === undefined || portText === undefined || restUrl === undefined) return null;
  const viewerPath = viewerPreviewPath(secret, { sessionId, port: Number(portText) }, viewer);
  return viewerPath === null ? null : `${viewerPath}${restUrl === '' ? '/' : restUrl}`;
}

export function verifiedPreviewOf(secret: Buffer, requestPath: string, listener: RequestTrust): ViewedPreview | null {
  const [, offeredKey, sessionId, portText] = PREVIEW_PATH_PATTERN.exec(requestPath) ?? [];
  if (offeredKey === undefined || sessionId === undefined || portText === undefined) return null;
  const target = { sessionId, port: Number(portText) };
  const viewer = viewerOfFrameKey(secret, offeredKey, previewScopeOf(target), listener);
  return viewer === null ? null : { ...target, viewer };
}

export function previewPathRewriteOf(secret: Buffer, preview: ViewedPreview): PreviewPathRewrite | null {
  const viewerPath = preview.viewer.kind === 'local' ? null : viewerPreviewPath(secret, preview, preview.viewer);
  return viewerPath === null ? null : { appPath: previewBasePath(secret, preview).slice(0, -1), viewerPath };
}

export function appUrlOf(viewerUrl: string, { appPath, viewerPath }: PreviewPathRewrite): string {
  return viewerUrl.replaceAll(viewerPath, appPath).replaceAll(encodeURIComponent(viewerPath), encodeURIComponent(appPath));
}

export function headersWithPath(headers: HeaderRecord, shownPath: string, replacementPath: string): HeaderRecord {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, typeof value === 'string' ? value.replaceAll(shownPath, replacementPath) : value?.map((each) => each.replaceAll(shownPath, replacementPath))]));
}

export function previewViewerHeaders(headers: HeaderRecord, { appPath, viewerPath }: PreviewPathRewrite, isBodyRewritten: boolean): HeaderRecord {
  const shown = Object.fromEntries(Object.entries(headers).filter(([name]) => !isBodyRewritten || name.toLowerCase() !== 'accept-ranges'));
  return headersWithPath(shown, appPath, viewerPath);
}

export function previewRefusal({ port, isShown }: { port: number; isShown: boolean }, glimmervoidPorts: readonly number[]): string | null {
  if (!isShown) return 'this session no longer shows this preview';
  if (glimmervoidPorts.includes(port)) return "a preview cannot point at Glimmervoid's own port";
  return null;
}

export function previewUpstreamHeaders(headers: Record<string, string | string[] | undefined>, requestOrigin: string | undefined): Record<string, string | string[] | undefined> {
  const kept = Object.fromEntries(Object.entries(headers).filter(([name]) => !UPSTREAM_HEADERS_DROPPED.includes(name.toLowerCase())));
  const sandboxed = { ...kept, 'content-security-policy': PREVIEW_CONTENT_POLICY, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', vary: 'Origin' };
  return requestOrigin === OPAQUE_ORIGIN ? { ...sandboxed, 'access-control-allow-origin': OPAQUE_ORIGIN } : sandboxed;
}

export type PreviewProbeAnswer = { kind: 'answered'; status: number; html: string | null } | { kind: 'silent' } | { kind: 'slow'; waitedMs: number };
export type PreviewProbeProblem = { problem: string; isBaseProblem: boolean };

const ROOT_ABSOLUTE_REFERENCE_PATTERN = /\b(?:src|href)\s*=\s*["'](\/(?!\/)[^"']*)["']/gi;
const NOT_FOUND_STATUS = 404;
const FIRST_SERVER_ERROR_STATUS = 500;

function rootReferencesOutsideBase(html: string, basePath: string): string[] {
  return [...html.matchAll(ROOT_ABSOLUTE_REFERENCE_PATTERN)].map(([, reference]) => reference ?? '').filter((reference) => !reference.startsWith(basePath));
}

export function previewProbeProblem(answer: PreviewProbeAnswer, port: number, basePath: string): PreviewProbeProblem | null {
  if (answer.kind === 'silent') return { problem: `nothing answers on port ${port}`, isBaseProblem: true };
  if (answer.kind === 'slow') return { problem: `port ${port} did not answer within ${answer.waitedMs / 1000} s; if its dev server is still starting, show it again once it answers`, isBaseProblem: false };
  if (answer.status === NOT_FOUND_STATUS) return { problem: `port ${port} answers 404 at ${basePath}`, isBaseProblem: true };
  if (answer.status >= FIRST_SERVER_ERROR_STATUS) return { problem: `port ${port} answers ${answer.status} at ${basePath}; fix the app's error, then show it again`, isBaseProblem: false };
  const outside = answer.html === null ? [] : rootReferencesOutsideBase(answer.html, basePath);
  if (outside.length > 0) return { problem: `the page on port ${port} loads ${outside[0]} from outside ${basePath}, which Glimmervoid does not forward, so the app ignores its base path`, isBaseProblem: true };
  return null;
}

const PREVIEW_PRELUDE_SCAN_MAX_BYTES = 16 * 1024;
const BASE_HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const INJECTED_EXTRA_STRIPPED_HEADERS = new Set(['content-length', 'content-encoding', 'etag', 'last-modified', 'cache-control', 'expires']);
const HTML_ACCEPTING_METHODS = new Set(['GET', 'POST']);
const UTF8_BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);

function firstHeaderValue(headers: Record<string, string | string[] | undefined>, name: string): string {
  const value = headers[name];
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? (value[0] ?? '') : '';
}

function hopByHopNamesOf(headers: Record<string, string | string[] | undefined>): Set<string> {
  const names = new Set(BASE_HOP_BY_HOP_HEADERS);
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'connection' || value === undefined) continue;
    const rawValues = Array.isArray(value) ? value : [value];
    for (const raw of rawValues) {
      for (const token of raw.split(',')) {
        const trimmed = token.trim().toLowerCase();
        if (trimmed !== '') names.add(trimmed);
      }
    }
  }
  return names;
}

export function shouldStripAcceptEncoding(method: string | undefined, acceptHeader: string | undefined): boolean {
  if (!HTML_ACCEPTING_METHODS.has((method ?? 'GET').toUpperCase())) return false;
  if (acceptHeader === undefined) return true;
  return /text\/html|\*\/\*/i.test(acceptHeader);
}

const NAVIGATION_FETCH_DESTS = new Set(['document', 'frame', 'iframe']);

const STATUSES_WITHOUT_A_WHOLE_BODY = new Set([204, 205, 206, 304]);

export type PreviewHtmlInjection = 'none' | 'shared-worker-shim' | 'shared-worker-shim-and-picker';

interface PreviewReplyFacts {
  method: string | undefined;
  statusCode: number | undefined;
  headers: Record<string, string | string[] | undefined>;
  fetchDest: string | undefined;
}

export function previewHtmlInjectionOf(reply: PreviewReplyFacts): PreviewHtmlInjection {
  const statusCode = reply.statusCode ?? 200;
  if (statusCode < 200 || STATUSES_WITHOUT_A_WHOLE_BODY.has(statusCode) || !isWholeHtmlNavigation(reply)) return 'none';
  return statusCode === 200 ? 'shared-worker-shim-and-picker' : 'shared-worker-shim';
}

function isWholeHtmlNavigation({ method, headers, fetchDest }: PreviewReplyFacts): boolean {
  if ((method ?? 'GET').toUpperCase() === 'HEAD') return false;
  if (fetchDest !== undefined && !NAVIGATION_FETCH_DESTS.has(fetchDest.trim().toLowerCase())) return false;
  if (firstHeaderValue(headers, 'content-range').trim() !== '') return false;
  const contentType = firstHeaderValue(headers, 'content-type').toLowerCase();
  if (!/^text\/html(?:\s*;|$)/.test(contentType)) return false;
  const encoding = firstHeaderValue(headers, 'content-encoding').trim().toLowerCase();
  return encoding === '' || encoding === 'identity';
}

function preludeCommentEnd(tail: string): number {
  if (tail.startsWith('<!-->')) return 5;
  if (tail.startsWith('<!--->')) return 6;
  const closer = /--!?>/.exec(tail.slice(4));
  return closer === null ? -1 : 4 + closer.index + closer[0].length;
}

function advancePreludeToken(tail: string): number | 'incomplete' | 'done' {
  if (/^<(?:!|!-|\?|\/)?$/.test(tail) || /^<!d(?:o(?:c(?:t(?:y(?:p(?:e)?)?)?)?)?)?$/i.test(tail)) return 'incomplete';
  if (tail.startsWith('<!--')) {
    const commentEnd = preludeCommentEnd(tail);
    return commentEnd === -1 ? 'incomplete' : commentEnd;
  }
  if (/^<!doctype\b/i.test(tail)) return tail.indexOf('>') === -1 ? 'incomplete' : 'done';
  if (tail.startsWith('<!') || tail.startsWith('<?') || /^<\/[^a-z]/i.test(tail)) {
    const closerIndex = tail.indexOf('>');
    return closerIndex === -1 ? 'incomplete' : closerIndex + 1;
  }
  return 'done';
}

function hasIncompletePrelude(buffer: Buffer): boolean {
  if (buffer.byteLength < UTF8_BOM_BYTES.length && UTF8_BOM_BYTES.subarray(0, buffer.byteLength).equals(buffer)) return true;
  const startOffset = buffer.subarray(0, UTF8_BOM_BYTES.length).equals(UTF8_BOM_BYTES) ? UTF8_BOM_BYTES.length : 0;
  const text = buffer.subarray(startOffset).toString('latin1');
  let cursor = 0;
  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor] ?? '')) cursor += 1;
    if (cursor >= text.length) return true;
    const step = advancePreludeToken(text.slice(cursor));
    if (step === 'incomplete') return true;
    if (step === 'done') return false;
    cursor += step;
  }
  return true;
}

export async function previewPreludeOffset(buffer: Buffer, isEof: boolean): Promise<number | null> {
  if (!isEof && buffer.byteLength < PREVIEW_PRELUDE_SCAN_MAX_BYTES && hasIncompletePrelude(buffer)) return null;
  return offsetAfterPagePrelude(async (position, byteCount) => buffer.subarray(position, position + byteCount));
}

export function previewPassthroughHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined> {
  const stripped = hopByHopNamesOf(headers);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !stripped.has(name.toLowerCase())));
}

export function previewInjectedHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined> {
  const stripped = hopByHopNamesOf(headers);
  const kept = Object.entries(headers).filter(([name]) => {
    const lower = name.toLowerCase();
    return !stripped.has(lower) && !INJECTED_EXTRA_STRIPPED_HEADERS.has(lower);
  });
  return Object.fromEntries([...kept, ['cache-control', 'no-store']]);
}
