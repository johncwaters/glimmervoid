import { Agent, request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Express, NextFunction, Request, Response } from 'express';
import { createProxyServer } from 'httpxy';
import { OPERATOR_HEADERS_DROPPED, PREVIEW_PREFIX_HEADER, previewBasePath, previewProbeProblem, previewRefusal, previewUpstreamHeaders, verifiedPreviewOf } from './core/preview-proxy-core.ts';
import type { PreviewProbeAnswer, PreviewProbeProblem } from './core/preview-proxy-core.ts';
import { errorMessage } from '../shared/text.ts';

const LOOPBACK_EITHER_FAMILY_AGENT = new Agent({ autoSelectFamily: true });
const PREVIEW_PROBE_TIMEOUT_MS = 10_000;
const PREVIEW_PROBE_MAX_HTML_BYTES = 512 * 1024;

interface PreviewProxyDependencies {
  secret: Buffer;
  isPreviewShown: (sessionId: string, port: number) => boolean;
  glimmervoidPortsFor: (request: IncomingMessage) => number[];
  logger: Pick<Console, 'warn'>;
}

export function mountPreviewProxy(app: Express, { secret, isPreviewShown, glimmervoidPortsFor, logger }: PreviewProxyDependencies): void {
  const proxy = createProxyServer({ xfwd: false, changeOrigin: true, agent: LOOPBACK_EITHER_FAMILY_AGENT });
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
    proxy.web(request, response, { target: `http://localhost:${port}` }).catch((forwardError: unknown) => {
      logger.warn(`[preview] ${sessionId} on port ${port}: ${errorMessage(forwardError)}`);
      if (!response.headersSent) response.status(502).type('text/plain').send(`nothing answered on port ${port}; is the dev server running?`);
    });
  });
}

export function createPreviewUpgrades({ secret, isPreviewShown, glimmervoidPortsFor, logger }: PreviewProxyDependencies) {
  const previewByOpenSocket = new Map<Duplex, { sessionId: string; port: number }>();
  const proxy = createProxyServer({ xfwd: false, changeOrigin: true, agent: LOOPBACK_EITHER_FAMILY_AGENT });
  proxy.on('proxyReqWs', (upstreamRequest, _request, socket) => {
    socket.once('close', () => upstreamRequest.destroy());
    upstreamRequest.once('response', (upstreamResponse) => {
      upstreamResponse.headers = previewUpstreamHeaders(upstreamResponse.headers, undefined);
    });
    upstreamRequest.once('upgrade', (upstreamResponse, upstreamSocket) => {
      upstreamResponse.headers = previewUpstreamHeaders(upstreamResponse.headers, undefined);
      socket.once('close', () => upstreamSocket.destroy());
      upstreamSocket.once('close', () => socket.destroy());
    });
  });

  function tryUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const preview = verifiedPreviewOf(secret, request.url ?? '');
    if (preview === null) return false;
    const { sessionId, port } = preview;
    const refusal = previewRefusal({ port, isShown: isPreviewShown(sessionId, port) }, glimmervoidPortsFor(request));
    socket.on('error', () => socket.destroy());
    if (refusal !== null) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return true;
    }
    for (const header of OPERATOR_HEADERS_DROPPED) delete request.headers[header];
    const target = `http://localhost:${port}`;
    request.headers.origin = target;
    request.headers[PREVIEW_PREFIX_HEADER] = previewBasePath(secret, preview).slice(0, -1);
    previewByOpenSocket.set(socket, preview);
    socket.once('close', () => previewByOpenSocket.delete(socket));
    proxy.ws(request, socket as Socket, { target }, head).catch((forwardError: unknown) => {
      logger.warn(`[preview] ${sessionId} socket on port ${port}: ${errorMessage(forwardError)}`);
      socket.destroy();
    });
    return true;
  }

  function closeUnshown(): void {
    for (const [socket, { sessionId, port }] of previewByOpenSocket) {
      if (!isPreviewShown(sessionId, port)) socket.destroy();
    }
  }

  function stop(): void {
    for (const socket of previewByOpenSocket.keys()) socket.destroy();
  }

  return { tryUpgrade, closeUnshown, stop };
}

export function probePreview(port: number, basePath: string): Promise<PreviewProbeProblem | null> {
  return new Promise((resolve) => {
    let answer: PreviewProbeAnswer = { kind: 'silent' };
    const htmlChunks: Buffer[] = [];
    let htmlBytes = 0;
    const probe = httpRequest({ host: 'localhost', port, path: basePath, agent: LOOPBACK_EITHER_FAMILY_AGENT, headers: { accept: 'text/html', [PREVIEW_PREFIX_HEADER]: basePath.slice(0, -1) } }, (response) => {
      const status = response.statusCode ?? 0;
      const isHtml = (response.headers['content-type'] ?? '').includes('text/html');
      if (!isHtml) {
        answer = { kind: 'answered', status, html: null };
        probe.destroy();
        return;
      }
      const settleWithHtml = () => {
        answer = { kind: 'answered', status, html: Buffer.concat(htmlChunks).toString('utf8') };
        probe.destroy();
      };
      response.on('data', (chunk: Buffer) => {
        htmlChunks.push(chunk);
        htmlBytes += chunk.length;
        if (htmlBytes >= PREVIEW_PROBE_MAX_HTML_BYTES) settleWithHtml();
      });
      response.on('end', settleWithHtml);
    });
    const deadline = setTimeout(() => {
      answer = { kind: 'slow', waitedMs: PREVIEW_PROBE_TIMEOUT_MS };
      probe.destroy();
    }, PREVIEW_PROBE_TIMEOUT_MS);
    probe.on('error', () => {});
    probe.on('close', () => {
      clearTimeout(deadline);
      resolve(previewProbeProblem(answer, port, basePath));
    });
    probe.end();
  });
}
