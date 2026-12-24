import type { Express, Request, Response } from 'express';
import { keyedFramePath, verifiedFrameRequest } from '../../core/frame-capability-core.ts';
import type { FrameViewer } from '../../core/frame-capability-core.ts';
import { openedPreviewUrl } from '../../core/preview-proxy-core.ts';
import { frameListenerOf, isFrameViewerAllowed, openingViewerOf, trackFrameResponse } from '../../frame-viewer-auth.ts';
import type { FrameViewerAuth } from '../../frame-viewer-auth.ts';
import { packFileHeaders } from '../../packs/core/pack-core.ts';
import { FRAME_OPEN_ROUTE, FRAME_ROUTE } from '../../../shared/contracts/whiteboard.ts';

export type PackFileSource = (packName: string, fingerprint: string, filePath: string) => Buffer | null;
const FRAME_OPEN_KEY = FRAME_OPEN_ROUTE.slice(FRAME_ROUTE.length + 1);

type BoardPageFileServer = (req: Request, res: Response, assetId: string, memberPath: string) => void;

function requestedFilePath(splat: unknown): string | null {
  if (!Array.isArray(splat) || splat.length === 0) return null;
  return splat.every((segment) => typeof segment === 'string') ? splat.join('/') : null;
}

function servePackFile(req: Request, res: Response, bytes: Buffer | null, filePath: string): void {
  if (bytes === null) {
    res.status(404).end();
    return;
  }
  for (const [name, value] of Object.entries(packFileHeaders(filePath, req.headers.origin))) res.setHeader(name, value);
  res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
  res.setHeader('Content-Length', String(bytes.byteLength));
  res.end(bytes);
}

export function mountKeyedFrameRoutes(app: Express, { secret, viewerAuth, serveBoardPageFile, packFileSource }: { secret: Buffer; viewerAuth: FrameViewerAuth; serveBoardPageFile: BoardPageFileServer; packFileSource: PackFileSource | null }): void {
  app.get(`${FRAME_ROUTE}/:key/*innerPath`, (req, res, next) => {
    const innerPath = requestedFilePath(req.params.innerPath);
    const verified = innerPath === null ? null : verifiedFrameRequest(secret, String(req.params.key), innerPath, frameListenerOf(viewerAuth, req));
    const frame = verified !== null && isFrameViewerAllowed(viewerAuth, req, verified.viewer) ? verified : null;
    if (frame === null && req.params.key === FRAME_OPEN_KEY) {
      next();
      return;
    }
    if (frame === null) {
      res.status(404).end();
      return;
    }
    trackFrameResponse(viewerAuth, req, res, frame.viewer);
    const [family, kind, scopeId] = frame.scope;
    if (family === 'whiteboards' && kind === 'pages' && scopeId !== undefined) {
      serveBoardPageFile(req, res, scopeId, frame.restPath);
      return;
    }
    if (family === 'packs' && kind !== undefined && scopeId !== undefined) {
      servePackFile(req, res, packFileSource?.(kind, scopeId, frame.restPath) ?? null, frame.restPath);
      return;
    }
    res.status(404).end();
  });
}

function openedFrameUrl(secret: Buffer, req: Request, viewer: FrameViewer): string | null {
  const requestUrl = req.url ?? '';
  const previewUrl = openedPreviewUrl(secret, requestUrl, viewer);
  if (previewUrl !== null) return previewUrl;
  const innerPath = requestedFilePath(req.params.innerPath);
  const keyedPath = innerPath === null ? null : keyedFramePath(secret, innerPath, viewer);
  const queryStart = requestUrl.indexOf('?');
  return keyedPath === null || queryStart === -1 ? keyedPath : `${keyedPath}${requestUrl.slice(queryStart)}`;
}

export function mountFrameOpenRoute(app: Express, secret: Buffer, viewerAuth: FrameViewerAuth): void {
  app.get(`${FRAME_OPEN_ROUTE}/*innerPath`, (req, res) => {
    const viewer = openingViewerOf(viewerAuth, req);
    const openedUrl = viewer === null ? null : openedFrameUrl(secret, req, viewer);
    if (openedUrl === null) {
      res.status(404).end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, openedUrl);
  });
}
