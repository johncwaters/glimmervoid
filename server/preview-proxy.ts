import { Agent, request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Express, NextFunction, Request, Response } from 'express';
import { createProxyServer } from 'httpxy';
import { DISPLAY_ELEMENT_PICKER_SCRIPT } from './core/display-element-picker-core.ts';
import {
  OPERATOR_HEADERS_DROPPED,
  PREVIEW_PREFIX_HEADER,
  previewBasePath,
  previewHtmlInjectionOf,
  previewInjectedHeaders,
  PREVIEW_SHARED_WORKER_SHIM,
  previewPassthroughHeaders,
  previewPreludeOffset,
  previewProbeProblem,
  previewRefusal,
  previewUpstreamHeaders,
  shouldStripAcceptEncoding,
  verifiedPreviewOf,
} from './core/preview-proxy-core.ts';
import type { PreviewHtmlInjection, PreviewProbeAnswer, PreviewProbeProblem } from './core/preview-proxy-core.ts';
import type { MachineForward, MachineFrames } from './machines/machine-frames.ts';
import { createPagePathRewriter } from './machines/machine-page-rewrite.ts';
import { errorMessage } from '../shared/text.ts';

const LOOPBACK_EITHER_FAMILY_AGENT = new Agent({ autoSelectFamily: true });
const NOT_FOUND_STATUS = 404;
const BAD_GATEWAY_STATUS = 502;
const MACHINE_REFUSED_TEXT = 'This page of a linked machine cannot be opened here.';
const MACHINE_SILENT_TEXT = 'The linked machine did not answer.';
const MACHINE_REPLY_SILENCE_MS = 150_000;
const MACHINE_UPGRADE_TIMEOUT_MS = 15_000;
const REFUSED_UPGRADE_HEAD = 'HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n';
const PREVIEW_PROBE_TIMEOUT_MS = 10_000;
const PREVIEW_PROBE_MAX_HTML_BYTES = 512 * 1024;

interface PreviewProxyDependencies {
  secret: Buffer;
  isPreviewShown: (sessionId: string, port: number) => boolean;
  glimmervoidPortsFor: (request: IncomingMessage) => number[];
  machineFrames?: MachineFrames | null;
  logger: Pick<Console, 'warn'>;
}

function safeWriteHead(
  response: ServerResponse,
  statusCode: number,
  statusMessage: string | undefined,
  headers: Record<string, string | string[] | undefined>,
  upstreamResponse: IncomingMessage,
  logger: Pick<Console, 'warn'>,
): boolean {
  try {
    response.writeHead(statusCode, statusMessage, headers);
    return true;
  } catch (writeHeadError: unknown) {
    logger.warn(`[preview] refused response headers: ${errorMessage(writeHeadError)}`);
    upstreamResponse.destroy();
    response.destroy();
    return false;
  }
}

function attachPreviewStreamGuards(upstreamResponse: IncomingMessage, response: ServerResponse, isStillShown: () => boolean): void {
  upstreamResponse.on('data', () => {
    if (isStillShown()) return;
    upstreamResponse.destroy();
    response.destroy();
  });
  upstreamResponse.on('error', () => response.destroy());
  upstreamResponse.on('aborted', () => response.destroy());
  response.on('close', () => {
    if (!response.writableEnded) upstreamResponse.destroy();
  });
}

const INJECTED_SCRIPTS_BY_INJECTION = {
  'shared-worker-shim': PREVIEW_SHARED_WORKER_SHIM,
  'shared-worker-shim-and-picker': Buffer.concat([PREVIEW_SHARED_WORKER_SHIM, DISPLAY_ELEMENT_PICKER_SCRIPT]),
} as const satisfies Record<Exclude<PreviewHtmlInjection, 'none'>, Buffer>;

function emitInjectedPrelude({ upstreamResponse, response, statusCode, headers, injectedScripts, logger }: PreviewResponseStream, combined: Buffer, preludeOffset: number): boolean {
  if (!safeWriteHead(response, statusCode, upstreamResponse.statusMessage, previewInjectedHeaders(headers), upstreamResponse, logger)) return false;
  if (preludeOffset > 0) response.write(combined.subarray(0, preludeOffset));
  response.write(injectedScripts);
  if (preludeOffset < combined.byteLength) response.write(combined.subarray(preludeOffset));
  return true;
}

type PreludePhase = 'buffering' | 'checking' | 'checking-ended' | 'streaming';

interface PreviewResponseStream {
  upstreamResponse: IncomingMessage;
  response: ServerResponse;
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  injectedScripts: Buffer;
  isStillShown: () => boolean;
  logger: Pick<Console, 'warn'>;
}

function streamInjectedHtmlResponse(stream: PreviewResponseStream): void {
  const { upstreamResponse, response, isStillShown, logger } = stream;
  const bufferedChunks: Buffer[] = [];
  let phase: PreludePhase = 'buffering';

  const finishPrelude = async (isEof: boolean): Promise<void> => {
    const combined = Buffer.concat(bufferedChunks);
    const initialOffset = await previewPreludeOffset(combined, isEof);
    if (phase === 'streaming' || response.destroyed || response.writableEnded) return;
    if (!isStillShown()) {
      upstreamResponse.destroy();
      response.destroy();
      return;
    }
    const isEnded = isEof || phase === 'checking-ended';
    const offset = initialOffset === null && isEnded ? await previewPreludeOffset(combined, true) : initialOffset;
    if (offset === null) {
      phase = 'buffering';
      upstreamResponse.resume();
      return;
    }
    phase = 'streaming';
    upstreamResponse.off('data', onPreludeChunk);
    upstreamResponse.off('end', onPreludeEnd);
    if (!emitInjectedPrelude(stream, combined, offset)) return;
    bufferedChunks.length = 0;
    if (isEnded) {
      response.end();
      return;
    }
    upstreamResponse.pipe(response);
  };

  const failInjection = (preludeError: unknown) => {
    logger.warn(`[preview] HTML injection failed: ${errorMessage(preludeError)}`);
    upstreamResponse.destroy();
    response.destroy();
  };

  const onPreludeChunk = (chunk: Buffer) => {
    if (phase === 'streaming' || !isStillShown()) return;
    bufferedChunks.push(chunk);
    upstreamResponse.pause();
    phase = 'checking';
    finishPrelude(false).catch(failInjection);
  };

  const onPreludeEnd = () => {
    if (phase === 'streaming') return;
    const wasChecking = phase === 'checking';
    phase = 'checking-ended';
    if (!wasChecking) finishPrelude(true).catch(failInjection);
  };

  upstreamResponse.on('data', onPreludeChunk);
  upstreamResponse.on('end', onPreludeEnd);
}

function forwardPreviewResponse(
  upstreamResponse: IncomingMessage,
  request: IncomingMessage,
  response: ServerResponse,
  isStillShown: () => boolean,
  logger: Pick<Console, 'warn'>,
): void {
  const statusCode = upstreamResponse.statusCode ?? 200;
  const headers = previewUpstreamHeaders(upstreamResponse.headers, request.headers.origin);
  attachPreviewStreamGuards(upstreamResponse, response, isStillShown);
  const injection = previewHtmlInjectionOf({ method: request.method, statusCode, headers, fetchDest: [request.headers['sec-fetch-dest']].flat()[0] });
  if (injection === 'none') {
    if (!safeWriteHead(response, statusCode, upstreamResponse.statusMessage, previewPassthroughHeaders(headers), upstreamResponse, logger)) return;
    upstreamResponse.pipe(response);
    return;
  }
  streamInjectedHtmlResponse({ upstreamResponse, response, statusCode, headers, injectedScripts: INJECTED_SCRIPTS_BY_INJECTION[injection], isStillShown, logger });
}

function forwardMachineResponse(upstreamResponse: IncomingMessage, response: ServerResponse, forward: MachineForward, logger: Pick<Console, 'warn'>): void {
  const statusCode = upstreamResponse.statusCode ?? BAD_GATEWAY_STATUS;
  const headers = forward.responseHeadersOf(upstreamResponse.headers, statusCode);
  if (headers === null) {
    refuseMachineRequest(response, NOT_FOUND_STATUS, MACHINE_REFUSED_TEXT);
    upstreamResponse.destroy();
    return;
  }
  if (forward.isBodyWithheld) {
    if (safeWriteHead(response, statusCode, upstreamResponse.statusMessage, headers, upstreamResponse, logger)) response.end();
    upstreamResponse.destroy();
    return;
  }
  attachPreviewStreamGuards(upstreamResponse, response, forward.isStillAllowed);
  const pathRewrite = forward.pathRewriteOf(upstreamResponse.headers, statusCode);
  if (pathRewrite !== null) {
    delete headers['content-length'];
    delete headers['accept-ranges'];
  }
  if (!safeWriteHead(response, statusCode, upstreamResponse.statusMessage, previewPassthroughHeaders(headers), upstreamResponse, logger)) return;
  response.flushHeaders();
  const page = pathRewrite === null ? upstreamResponse : upstreamResponse.pipe(createPagePathRewriter(pathRewrite));
  page.pipe(response);
}

function refuseMachineRequest(response: ServerResponse, statusCode: number, text: string): void {
  response.writeHead(statusCode, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "sandbox; default-src 'none'" });
  response.end(text);
}

export function mountPreviewProxy(app: Express, { secret, isPreviewShown, glimmervoidPortsFor, machineFrames = null, logger }: PreviewProxyDependencies): void {
  const machineForwardByRequest = new WeakMap<IncomingMessage, MachineForward>();
  const proxy = createProxyServer({ xfwd: false, changeOrigin: true, selfHandleResponse: true });
  proxy.on('proxyRes', (upstreamResponse, request, response) => {
    const machineForward = machineForwardByRequest.get(request);
    if (machineForward !== undefined) {
      forwardMachineResponse(upstreamResponse, response, machineForward, logger);
      return;
    }
    const preview = verifiedPreviewOf(secret, request.url ?? '');
    forwardPreviewResponse(upstreamResponse, request, response, () => preview !== null && isPreviewShown(preview.sessionId, preview.port), logger);
  });

  function answerMachineRequest(request: Request, response: Response): boolean {
    const answer = machineFrames?.answerOf(request, false) ?? null;
    if (machineFrames === null || answer === null) return false;
    if (answer.action === 'refuse') {
      refuseMachineRequest(response, NOT_FOUND_STATUS, MACHINE_REFUSED_TEXT);
      return true;
    }
    if (answer.action === 'answer') {
      response.writeHead(answer.status, answer.headers);
      response.end();
      return true;
    }
    const { forward } = answer;
    machineForwardByRequest.set(request, forward);
    machineFrames.keepOpenWhileAllowed(response, forward);
    request.url = forward.upstreamUrl;
    proxy.web(request, response, { target: forward.origin, proxyTimeout: MACHINE_REPLY_SILENCE_MS }).catch((forwardError: unknown) => {
      logger.warn(`[machines] ${forward.machineId} page: ${errorMessage(forwardError)}`);
      if (!response.headersSent) refuseMachineRequest(response, BAD_GATEWAY_STATUS, MACHINE_SILENT_TEXT);
    });
    return true;
  }

  app.use((request: Request, response: Response, next: NextFunction) => {
    if (answerMachineRequest(request, response)) return;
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
    if (shouldStripAcceptEncoding(request.method, request.headers.accept)) delete request.headers['accept-encoding'];
    request.headers[PREVIEW_PREFIX_HEADER] = previewBasePath(secret, preview).slice(0, -1);
    proxy.web(request, response, { target: `http://localhost:${port}`, agent: LOOPBACK_EITHER_FAMILY_AGENT }).catch((forwardError: unknown) => {
      logger.warn(`[preview] ${sessionId} on port ${port}: ${errorMessage(forwardError)}`);
      if (!response.headersSent) response.status(502).type('text/plain').send(`nothing answered on port ${port}; is the dev server running?`);
    });
  });
}

function relayUpgradeAnswer(upstreamRequest: ClientRequest, socket: Duplex, browserHeadersOf: (upstreamResponse: IncomingMessage) => Record<string, string | string[] | undefined>): void {
  socket.once('close', () => upstreamRequest.destroy());
  upstreamRequest.once('response', (upstreamResponse) => {
    upstreamResponse.headers = browserHeadersOf(upstreamResponse) as IncomingMessage['headers'];
  });
  upstreamRequest.once('upgrade', (upstreamResponse, upstreamSocket) => {
    upstreamResponse.headers = browserHeadersOf(upstreamResponse) as IncomingMessage['headers'];
    socket.once('close', () => upstreamSocket.destroy());
    upstreamSocket.once('close', () => socket.destroy());
  });
}

export function createPreviewUpgrades({ secret, isPreviewShown, glimmervoidPortsFor, machineFrames = null, logger }: PreviewProxyDependencies) {
  const machineForwardByRequest = new WeakMap<IncomingMessage, MachineForward>();
  const previewByOpenSocket = new Map<Duplex, { sessionId: string; port: number }>();
  const proxy = createProxyServer({ xfwd: false, changeOrigin: true });
  proxy.on('proxyReqWs', (upstreamRequest, request, socket) => {
    const machineForward = machineForwardByRequest.get(request);
    const browserHeadersOf = (upstreamResponse: IncomingMessage) => machineForward?.responseHeadersOf(upstreamResponse.headers, upstreamResponse.statusCode) ?? previewUpstreamHeaders(upstreamResponse.headers, undefined);
    relayUpgradeAnswer(upstreamRequest, socket, browserHeadersOf);
  });

  function tryMachineUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const answer = machineFrames?.answerOf(request, true) ?? null;
    if (machineFrames === null || answer === null) return false;
    socket.on('error', () => socket.destroy());
    if (answer.action !== 'forward') {
      socket.end(REFUSED_UPGRADE_HEAD);
      return true;
    }
    const { forward } = answer;
    machineForwardByRequest.set(request, forward);
    machineFrames.keepOpenWhileAllowed(socket, forward);
    request.url = forward.upstreamUrl;
    proxy.ws(request, socket as Socket, { target: forward.origin, upgradeTimeout: MACHINE_UPGRADE_TIMEOUT_MS }, head).catch((forwardError: unknown) => {
      logger.warn(`[machines] ${forward.machineId} socket: ${errorMessage(forwardError)}`);
      socket.destroy();
    });
    return true;
  }

  function tryUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (tryMachineUpgrade(request, socket, head)) return true;
    const preview = verifiedPreviewOf(secret, request.url ?? '');
    if (preview === null) return false;
    const { sessionId, port } = preview;
    const refusal = previewRefusal({ port, isShown: isPreviewShown(sessionId, port) }, glimmervoidPortsFor(request));
    socket.on('error', () => socket.destroy());
    if (refusal !== null) {
      socket.end(REFUSED_UPGRADE_HEAD);
      return true;
    }
    for (const header of OPERATOR_HEADERS_DROPPED) delete request.headers[header];
    const target = `http://localhost:${port}`;
    request.headers.origin = target;
    request.headers[PREVIEW_PREFIX_HEADER] = previewBasePath(secret, preview).slice(0, -1);
    previewByOpenSocket.set(socket, preview);
    socket.once('close', () => previewByOpenSocket.delete(socket));
    proxy.ws(request, socket as Socket, { target, agent: LOOPBACK_EITHER_FAMILY_AGENT }, head).catch((forwardError: unknown) => {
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
