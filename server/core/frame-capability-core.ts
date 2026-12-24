import crypto from 'node:crypto';
import { LINKED_FRAME_KEY_SOURCE, LINKED_FRAME_SCOPE_SEGMENTS as FRAME_SCOPE_SEGMENTS } from '../../shared/contracts/machines.ts';
import { FRAME_OPEN_ROUTE, FRAME_ROUTE } from '../../shared/contracts/whiteboard.ts';
import type { RequestTrust } from './request-trust.ts';

const FRAME_KEY_PATTERN = new RegExp(`^${LINKED_FRAME_KEY_SOURCE}$`);
const DEVICE_ID_BYTES = 8;
const DEVICE_ID_HEX_LENGTH = DEVICE_ID_BYTES * 2;
const DEVICE_KEY_MARK = 'device';

type FrameViewer = { kind: 'local' } | { kind: 'device'; deviceId: string };
type FrameRequest = { scope: readonly string[]; restPath: string; viewer: FrameViewer };
type ViewerListener = { listener: RequestTrust; isOwner: boolean };

const LOCAL_VIEWER: FrameViewer = { kind: 'local' };

function frameSegmentsOf(innerPath: string): string[] | null {
  const segments = innerPath.split('/');
  if (segments.length <= FRAME_SCOPE_SEGMENTS) return null;
  const isEverySegmentPlain = segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
  return isEverySegmentPlain ? segments : null;
}

function frameKeyOf(secret: Buffer, scope: readonly string[]): string {
  return crypto.createHmac('sha256', secret).update(scope.join('\0')).digest('hex');
}

function deviceIdHexOf(deviceId: string): string | null {
  const idBytes = Buffer.from(deviceId, 'base64url');
  const isWholeId = idBytes.length === DEVICE_ID_BYTES && idBytes.toString('base64url') === deviceId;
  return isWholeId ? idBytes.toString('hex') : null;
}

function viewerFrameKeyOf(secret: Buffer, scope: readonly string[], viewer: FrameViewer): string | null {
  if (viewer.kind === 'local') return frameKeyOf(secret, scope);
  const deviceIdHex = deviceIdHexOf(viewer.deviceId);
  if (deviceIdHex === null) return null;
  const deviceProof = frameKeyOf(secret, [...scope, DEVICE_KEY_MARK, viewer.deviceId]).slice(DEVICE_ID_HEX_LENGTH);
  return `${deviceIdHex}${deviceProof}`;
}

function isSameKey(expectedKey: string | null, offeredKey: string): boolean {
  if (expectedKey === null || !FRAME_KEY_PATTERN.test(offeredKey)) return false;
  return crypto.timingSafeEqual(Buffer.from(expectedKey), Buffer.from(offeredKey));
}

function isFrameKeyRight(secret: Buffer, offeredKey: string, scope: readonly string[]): boolean {
  return isSameKey(frameKeyOf(secret, scope), offeredKey);
}

function viewerOfFrameKey(secret: Buffer, offeredKey: string, scope: readonly string[], listener: RequestTrust): FrameViewer | null {
  if (!FRAME_KEY_PATTERN.test(offeredKey)) return null;
  if (listener === 'local') return isFrameKeyRight(secret, offeredKey, scope) ? LOCAL_VIEWER : null;
  const viewer: FrameViewer = { kind: 'device', deviceId: Buffer.from(offeredKey.slice(0, DEVICE_ID_HEX_LENGTH), 'hex').toString('base64url') };
  return isSameKey(viewerFrameKeyOf(secret, scope, viewer), offeredKey) ? viewer : null;
}

function isViewerAllowed(viewer: FrameViewer, { listener, isOwner }: ViewerListener, isDeviceTrusted: (deviceId: string) => boolean): boolean {
  if (viewer.kind === 'local') return listener === 'local';
  return listener === 'remote' && isOwner && isDeviceTrusted(viewer.deviceId);
}

function encodedPathOf(segments: readonly string[]): string {
  return segments.map(encodeURIComponent).join('/');
}

function keyedFramePath(secret: Buffer, innerPath: string, viewer: FrameViewer): string | null {
  const segments = frameSegmentsOf(innerPath);
  const key = segments === null ? null : viewerFrameKeyOf(secret, segments.slice(0, FRAME_SCOPE_SEGMENTS), viewer);
  return segments === null || key === null ? null : `${FRAME_ROUTE}/${key}/${encodedPathOf(segments)}`;
}

function openFramePath(innerPath: string): string | null {
  const segments = frameSegmentsOf(innerPath);
  return segments === null ? null : `${FRAME_OPEN_ROUTE}/${encodedPathOf(segments)}`;
}

function verifiedFrameRequest(secret: Buffer, offeredKey: string, innerPath: string, listener: RequestTrust): FrameRequest | null {
  const segments = frameSegmentsOf(innerPath);
  if (segments === null) return null;
  const scope = segments.slice(0, FRAME_SCOPE_SEGMENTS);
  const viewer = viewerOfFrameKey(secret, offeredKey, scope, listener);
  return viewer === null ? null : { scope, restPath: segments.slice(FRAME_SCOPE_SEGMENTS).join('/'), viewer };
}

export { LOCAL_VIEWER, frameKeyOf, isFrameKeyRight, isViewerAllowed, keyedFramePath, openFramePath, verifiedFrameRequest, viewerFrameKeyOf, viewerOfFrameKey };
export type { FrameViewer };
