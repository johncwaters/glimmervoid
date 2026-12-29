import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { SpeechTranscribeReply } from '../../shared/contracts/speech.ts';
import { errorMessage } from '../../shared/text.ts';
import {
  decideWatchBridgeStart,
  isWatchTokenAuthorized,
  normalizeWatchBridgeConfig,
  parseWatchSlotLimit,
  summarizeWatchSessions,
} from './core/watch-bridge-core.ts';
import type { WatchSessionRow } from './core/watch-bridge-core.ts';
import { createWatchVoiceHandler } from './watch-voice.ts';

type WatchBridgeState = 'stopped' | 'starting' | 'listening' | 'stopping';

type WatchVoiceHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  rawUrl: string,
) => Promise<void>;

interface WatchBridgeDeps {
  readConfig: () => unknown;
  occupiedPorts?: () => readonly (number | null | undefined)[];
  listSessions: () => WatchSessionRow[];
  transcribe?: (wav: Uint8Array, language: string) => Promise<SpeechTranscribeReply>;
  deliverReply?: (sessionId: string, text: string) => Promise<{ ok: boolean; error?: string }>;
  handleVoice?: WatchVoiceHandler;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

interface WatchBridge {
  start(): Promise<number | null>;
  stop(): Promise<void>;
  boundPort(): number | null;
  state(): WatchBridgeState;
}

const WATCH_STATUS_PATH = '/watch/status';
const WATCH_VOICE_PATH = '/watch/voice';
const WATCH_TOKEN_HEADER = 'x-watch-token';

function writePlain(response: ServerResponse, statusCode: number, body: string): void {
  if (response.writableEnded || response.destroyed) return;
  if (response.headersSent) { response.end(); return; }
  response.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=ascii', 'Cache-Control': 'no-store' });
  response.end(body);
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function listenHttpServer(server: Server, port: number, bindHost: string): Promise<'listening' | 'closed'> {
  return new Promise<'listening' | 'closed'>((resolve, reject) => {
    const cleanup = () => {
      server.off('error', onError);
      server.off('listening', onListening);
      server.off('close', onClose);
    };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onListening = () => { cleanup(); resolve('listening'); };
    const onClose = () => { cleanup(); resolve('closed'); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.once('close', onClose);
    server.listen(port, bindHost);
  });
}

function createWatchHttpServer(context: WatchRequestContext): Server {
  return http.createServer({ requestTimeout: 0, headersTimeout: 60_000 }, (request, response) => {
    handleWatchRequest(request, response, context).catch((error: unknown) => {
      context.logger.error(`[watch-bridge] request failed: ${errorMessage(error)}`);
      writePlain(response, 500, 'status=error\n');
    });
  });
}

function boundPortOf(server: Server): number | null {
  const address = server.address();
  if (address === null || typeof address === 'string') return null;
  return address.port;
}

interface WatchRequestContext {
  tokenHash: string;
  deps: WatchBridgeDeps;
  voiceHandler: WatchVoiceHandler | null;
  logger: Pick<Console, 'log' | 'warn' | 'error'>;
}

async function handleWatchRequest(
  request: IncomingMessage,
  response: ServerResponse,
  context: WatchRequestContext,
): Promise<void> {
  const rawUrl = request.url ?? '';
  const pathname = rawUrl.split('?')[0];
  const tokenHeader = request.headers[WATCH_TOKEN_HEADER];

  if (pathname === WATCH_VOICE_PATH) {
    if (request.method !== 'POST') { writePlain(response, 405, 'method not allowed\n'); return; }
    if (!isWatchTokenAuthorized(tokenHeader, context.tokenHash)) { writePlain(response, 401, 'unauthorized\n'); return; }
    if (!context.voiceHandler) { writePlain(response, 501, 'status=error\nerror=voice unavailable\nend=1\n'); return; }
    await context.voiceHandler(request, response, rawUrl);
    return;
  }

  if (pathname !== WATCH_STATUS_PATH) { writePlain(response, 404, 'not found\n'); return; }
  if (request.method !== 'GET') { writePlain(response, 405, 'method not allowed\n'); return; }
  if (!isWatchTokenAuthorized(tokenHeader, context.tokenHash)) { writePlain(response, 401, 'unauthorized\n'); return; }

  try {
    const payload = summarizeWatchSessions(context.deps.listSessions(), parseWatchSlotLimit(rawUrl));
    writePlain(response, 200, payload);
  } catch (error) {
    context.logger.warn(`[watch-bridge] status summary failed: ${errorMessage(error)}`);
    writePlain(response, 503, 'status=error\n');
  }
}

export function createWatchBridge(deps: WatchBridgeDeps): WatchBridge {
  const logger = deps.logger ?? console;
  let lifecycle: WatchBridgeState = 'stopped';
  let activeServer: Server | null = null;
  let activePort: number | null = null;
  let stopPromise: Promise<void> | null = null;

  function resetStopped(): void {
    activeServer = null;
    activePort = null;
    lifecycle = 'stopped';
  }

  async function start(): Promise<number | null> {
    if (lifecycle !== 'stopped') return activePort;
    const decision = decideWatchBridgeStart(normalizeWatchBridgeConfig(deps.readConfig()), deps.occupiedPorts?.() ?? []);
    if (!decision.shouldStart) {
      if (decision.reason !== 'disabled') logger.warn(`[watch-bridge] not started: ${decision.detail}`);
      return null;
    }

    lifecycle = 'starting';
    const voiceHandler = deps.handleVoice ?? (deps.transcribe && deps.deliverReply
      ? createWatchVoiceHandler({ transcribe: deps.transcribe, deliverReply: deps.deliverReply, logger })
      : null);
    const server = createWatchHttpServer({ tokenHash: decision.tokenHash, deps, voiceHandler, logger });
    activeServer = server;

    let outcome: 'listening' | 'closed';
    try {
      outcome = await listenHttpServer(server, decision.config.port, decision.config.bindHost);
    } catch (error) {
      logger.warn(`[watch-bridge] failed to bind ${decision.config.bindHost}:${decision.config.port}: ${errorMessage(error)}`);
      if (lifecycle === 'starting') resetStopped();
      return null;
    }

    if (outcome !== 'listening' || lifecycle !== 'starting') {
      if (activeServer === server) await closeHttpServer(server);
      if (lifecycle === 'starting') resetStopped();
      return null;
    }

    activePort = boundPortOf(server);
    lifecycle = 'listening';
    logger.log(`[watch-bridge] listening on http://${decision.config.bindHost}:${activePort}${WATCH_STATUS_PATH}`);
    return activePort;
  }

  async function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    if (lifecycle === 'stopped') return;
    lifecycle = 'stopping';
    const server = activeServer;
    activeServer = null;
    activePort = null;
    stopPromise = (server ? closeHttpServer(server) : Promise.resolve()).finally(() => {
      lifecycle = 'stopped';
      stopPromise = null;
    });
    return stopPromise;
  }

  return { start, stop, boundPort: () => activePort, state: () => lifecycle };
}
