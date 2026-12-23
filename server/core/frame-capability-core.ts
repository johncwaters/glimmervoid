import crypto from 'node:crypto';
import { LINKED_FRAME_KEY_SOURCE, LINKED_FRAME_SCOPE_SEGMENTS as FRAME_SCOPE_SEGMENTS } from '../../shared/contracts/machines.ts';
import { FRAME_ROUTE } from '../../shared/contracts/whiteboard.ts';

const FRAME_KEY_PATTERN = new RegExp(`^${LINKED_FRAME_KEY_SOURCE}$`);

type FrameRequest = { scope: readonly string[]; restPath: string };

function frameSegmentsOf(innerPath: string): string[] | null {
  const segments = innerPath.split('/');
  if (segments.length <= FRAME_SCOPE_SEGMENTS) return null;
  const isEverySegmentPlain = segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
  return isEverySegmentPlain ? segments : null;
}

function frameKeyOf(secret: Buffer, scope: readonly string[]): string {
  return crypto.createHmac('sha256', secret).update(scope.join('\0')).digest('hex');
}

function encodedPathOf(segments: readonly string[]): string {
  return segments.map(encodeURIComponent).join('/');
}

function keyedFramePath(secret: Buffer, innerPath: string): string | null {
  const segments = frameSegmentsOf(innerPath);
  if (segments === null) return null;
  return `${FRAME_ROUTE}/${frameKeyOf(secret, segments.slice(0, FRAME_SCOPE_SEGMENTS))}/${encodedPathOf(segments)}`;
}

function isFrameKeyRight(secret: Buffer, offeredKey: string, scope: readonly string[]): boolean {
  if (!FRAME_KEY_PATTERN.test(offeredKey)) return false;
  return crypto.timingSafeEqual(Buffer.from(frameKeyOf(secret, scope)), Buffer.from(offeredKey));
}

function verifiedFrameRequest(secret: Buffer, offeredKey: string, innerPath: string): FrameRequest | null {
  const segments = frameSegmentsOf(innerPath);
  if (segments === null) return null;
  const scope = segments.slice(0, FRAME_SCOPE_SEGMENTS);
  return isFrameKeyRight(secret, offeredKey, scope) ? { scope, restPath: segments.slice(FRAME_SCOPE_SEGMENTS).join('/') } : null;
}

export { frameKeyOf, isFrameKeyRight, keyedFramePath, verifiedFrameRequest };
