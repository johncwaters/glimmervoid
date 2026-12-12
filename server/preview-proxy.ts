import type { IncomingMessage } from 'node:http';
import type { Express, NextFunction, Request, Response } from 'express';
import { createProxyServer } from 'httpxy';
import { OPERATOR_HEADERS_DROPPED, PREVIEW_PREFIX_HEADER, previewBasePath, previewRefusal, previewUpstreamHeaders, verifiedPreviewOf } from './core/preview-proxy-core.ts';
import { errorMessage } from '../shared/text.ts';

interface PreviewProxyDependencies {
  secret: Buffer;
  isPreviewShown: (sessionId: string, port: number) => boolean;
  glimmervoidPortsFor: (request: IncomingMessage) => number[];
  logger: Pick<Console, 'warn'>;
}

export function mountPreviewProxy(app: Express, { secret, isPreviewShown, glimmervoidPortsFor, logger }: PreviewProxyDependencies): void {
  const proxy = createProxyServer({ xfwd: false, changeOrigin: true });
  proxy.on('proxyRes', (upstreamResponse, request, response) => {
    const preview = verifiedPreviewOf(secret, request.url ?? '');
    upstreamResponse.on('data', () => {
      if (preview === null || !isPreviewShown(preview.sessionId, preview.port)) response.destroy();
    });
    upstreamResponse.headers = previewUpstreamHeaders(upstreamResponse.headers, request.headers.origin);
  });
  app.use((request: Request, response: Response, next: NextFunction) => {
    const preview = verifiedPreviewOf(secret, request.url ?? '');
    if (preview === null) {
      next();
      return;
    }
    const { sessionId, port } = preview;
    const refusal = previewRefusal({ port, isShown: isPreviewShown(sessionId, port) }, glimmervoidPortsFor(request));
    if (refusal !== null) {
      response.status(404).type('text/plain').send(refusal);
      return;
    }
    for (const header of OPERATOR_HEADERS_DROPPED) delete request.headers[header];
    request.headers[PREVIEW_PREFIX_HEADER] = previewBasePath(secret, preview).slice(0, -1);
    proxy.web(request, response, { target: `http://127.0.0.1:${port}` }).catch((forwardError: unknown) => {
      logger.warn(`[preview] ${sessionId} on port ${port}: ${errorMessage(forwardError)}`);
      if (!response.headersSent) response.status(502).type('text/plain').send(`nothing answered on port ${port}; is the dev server running?`);
    });
  });
}
