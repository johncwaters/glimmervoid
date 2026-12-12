import { FRAME_ROUTE } from '../../shared/contracts/whiteboard.ts';
import { frameKeyOf, isFrameKeyRight } from './frame-capability-core.ts';

const PREVIEW_SCOPE_NAME = 'previews';
const PREVIEW_PATH_PATTERN = new RegExp(`^${FRAME_ROUTE}/([^/?]+)/${PREVIEW_SCOPE_NAME}/([A-Za-z0-9-]{1,64})/([1-9][0-9]{0,4})(?:[/?]|$)`);

type PreviewTarget = { sessionId: string; port: number };

const PREVIEW_CONTENT_POLICY = 'sandbox allow-scripts allow-forms';

const OPAQUE_ORIGIN = 'null';
const UPSTREAM_HEADERS_DROPPED = ['access-control-allow-origin', 'access-control-allow-credentials', 'content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'set-cookie', 'clear-site-data', 'strict-transport-security'];
export const PREVIEW_PREFIX_HEADER = 'x-forwarded-prefix';
export const OPERATOR_HEADERS_DROPPED: readonly string[] = ['cookie', 'authorization', 'x-glimmervoid-page-token'];

function previewScopeOf({ sessionId, port }: PreviewTarget): string[] {
  return [PREVIEW_SCOPE_NAME, sessionId, String(port)];
}

export function previewBasePath(secret: Buffer, target: PreviewTarget): string {
  const scope = previewScopeOf(target);
  return `${FRAME_ROUTE}/${frameKeyOf(secret, scope)}/${scope.join('/')}/`;
}

export function verifiedPreviewOf(secret: Buffer, requestPath: string): PreviewTarget | null {
  const [, offeredKey, sessionId, portText] = PREVIEW_PATH_PATTERN.exec(requestPath) ?? [];
  if (offeredKey === undefined || sessionId === undefined || portText === undefined) return null;
  const target = { sessionId, port: Number(portText) };
  return isFrameKeyRight(secret, offeredKey, previewScopeOf(target)) ? target : null;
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
