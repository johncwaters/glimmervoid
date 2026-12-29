import type { IncomingMessage, ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';
import type { SpeechTranscribeReply } from '../../shared/contracts/speech.ts';
import { errorMessage } from '../../shared/text.ts';
import { sanitizeWatchAscii } from './core/watch-bridge-core.ts';
import {
  MAX_VOICE_DURATION_SECS,
  MAX_VOICE_TOTAL_BYTES,
  MIN_SPEECH_CENTERED_PEAK,
  MIN_VOICE_PCM_BYTES,
  VOICE_PREVIEW_CHARS,
  createSegmentedVoiceSession,
  tailPreview,
} from './core/watch-voice-stream-core.ts';
import type { PcmSampleStats, SegmentedVoiceSession } from './core/watch-voice-stream-core.ts';

const UPLOAD_IDLE_TIMEOUT_MS = 15_000;
const MAX_UPLOAD_DURATION_MS = (MAX_VOICE_DURATION_SECS + 15) * 1000;
const WATCH_SESSION_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;

interface HttpError extends Error {
  statusCode?: number;
}

interface WatchVoiceDeps {
  transcribe: (wav: Uint8Array, language: string) => Promise<SpeechTranscribeReply>;
  deliverReply: (sessionId: string, text: string) => Promise<{ ok: boolean; error?: string }>;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
  idleTimeoutMs?: number;
}

interface VoiceUploadInvocation {
  request: IncomingMessage;
  response: ServerResponse;
  sessionId: string;
  isPartialsEnabled: boolean;
  deps: WatchVoiceDeps;
  idleTimeoutMs: number;
}

function isResponseClosed(response: ServerResponse): boolean {
  return response.destroyed || response.writableEnded || Boolean(response.socket?.destroyed);
}

function parseVoiceQuery(rawUrl: string): { sessionId: string | null; isPartialsEnabled: boolean } {
  const queryIndex = rawUrl.indexOf('?');
  if (queryIndex === -1) return { sessionId: null, isPartialsEnabled: false };
  const params = new URLSearchParams(rawUrl.slice(queryIndex + 1));
  const rawSession = params.get('session') ?? '';
  return {
    sessionId: WATCH_SESSION_ID_PATTERN.test(rawSession) ? rawSession : null,
    isPartialsEnabled: params.get('partials') === '1',
  };
}

function makeHttpError(message: string, statusCode: number): HttpError {
  const error: HttpError = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function readStreamIntoSession(
  request: IncomingMessage,
  voiceSession: SegmentedVoiceSession,
  abortController: AbortController,
  idleTimeoutMs: number,
): Promise<void> {
  const hardTimeoutSignal = AbortSignal.timeout(MAX_UPLOAD_DURATION_MS);
  const signal = AbortSignal.any([hardTimeoutSignal, abortController.signal]);
  const onIdleTimeout = () => {
    request.pause();
    abortController.abort(makeHttpError('upload timeout', 408));
  };
  request.setTimeout(idleTimeoutMs, onIdleTimeout);

  const onData = (chunk: Buffer) => {
    if (!voiceSession.append(chunk)) {
      request.pause();
      abortController.abort(voiceSession.fatalError() ?? makeHttpError('payload too large', 413));
    }
  };
  request.on('data', onData);
  try {
    await finished(request, { signal, cleanup: true });
  } catch (error) {
    request.pause();
    if (abortController.signal.aborted) throw abortController.signal.reason;
    if (hardTimeoutSignal.aborted) throw makeHttpError('upload timeout', 408);
    throw error;
  } finally {
    request.setTimeout(0);
    request.off('timeout', onIdleTimeout);
    request.off('data', onData);
  }
}

function writeVoiceError(request: IncomingMessage, response: ServerResponse, error: unknown): void {
  if (isResponseClosed(response)) { request.destroy(); return; }
  const statusCode = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
    ? error.statusCode
    : 503;
  const httpCode = statusCode === 413 || statusCode === 408 || statusCode === 400 ? statusCode : 503;
  const label = sanitizeWatchAscii(errorMessage(error), 48) || 'voice failed';
  if (!response.headersSent) {
    response.writeHead(httpCode, { 'Content-Type': 'text/plain; charset=ascii', Connection: 'close' });
  }
  response.end(`status=error\nerror=${label}\nend=1\n`, () => {
    if (httpCode === 413 || httpCode === 408) request.destroy();
  });
}

async function transcribeWavClip(
  transcribe: WatchVoiceDeps['transcribe'],
  wav: Uint8Array,
  stats: PcmSampleStats,
): Promise<string> {
  if (stats.centeredPeak < MIN_SPEECH_CENTERED_PEAK) return '';
  const reply = await transcribe(wav, 'en');
  if ('trouble' in reply) throw new Error(`stt ${reply.trouble}`);
  return reply.text;
}

async function finishVoiceCapture(
  sessionId: string,
  voiceSession: SegmentedVoiceSession,
  response: ServerResponse,
  deps: WatchVoiceDeps,
): Promise<void> {
  if (isResponseClosed(response)) { await voiceSession.abort(); return; }
  if (voiceSession.byteLength() < MIN_VOICE_PCM_BYTES) {
    await voiceSession.abort();
    if (!response.headersSent) response.writeHead(400, { 'Content-Type': 'text/plain; charset=ascii', Connection: 'close' });
    response.end('status=error\nerror=audio too short\nend=1\n');
    return;
  }
  const summary = await voiceSession.finish();
  if (isResponseClosed(response)) return;
  if (summary.transcript.length > 0) {
    const delivered = await deps.deliverReply(sessionId, summary.transcript);
    if (!delivered.ok) {
      const label = sanitizeWatchAscii(delivered.error ?? 'delivery failed', 48) || 'delivery failed';
      if (!response.headersSent) response.writeHead(503, { 'Content-Type': 'text/plain; charset=ascii', Connection: 'close' });
      response.end(`status=error\nerror=${label}\nend=1\n`);
      return;
    }
  }
  if (!response.headersSent) {
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=ascii', 'Cache-Control': 'no-store', Connection: 'close' });
  }
  response.end(`status=ok\ntext=${tailPreview(summary.transcript, VOICE_PREVIEW_CHARS)}\nend=1\n`);
}

async function runVoiceUpload({
  request,
  response,
  sessionId,
  isPartialsEnabled,
  deps,
  idleTimeoutMs,
}: VoiceUploadInvocation): Promise<void> {
  const logger = deps.logger ?? console;
  const abortController = new AbortController();
  let isCompleted = false;
  const voiceSession = createSegmentedVoiceSession({
    onPartial: isPartialsEnabled
      ? (preview) => { if (!isResponseClosed(response)) response.write(`partial=${preview}\n`); }
      : undefined,
    onFatalError: (error) => { request.pause(); abortController.abort(error); },
    onBackpressureChange: (isBackpressured) => {
      if (isBackpressured) { request.pause(); return; }
      if (!abortController.signal.aborted) request.resume();
    },
    transcribeSegment: (wav, stats) => transcribeWavClip(deps.transcribe, wav, stats),
    transcribePartial: async (wav) => {
      const reply = await deps.transcribe(wav, 'en');
      return 'trouble' in reply ? '' : reply.text;
    },
  });
  const onClose = () => {
    if (response.writableEnded) return;
    voiceSession.cancel();
    abortController.abort(new Error('client disconnected'));
  };
  request.once('aborted', onClose);
  response.once('close', onClose);
  try {
    if (isPartialsEnabled) {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=ascii', 'Cache-Control': 'no-store', Connection: 'close' });
      response.flushHeaders();
    }
    await readStreamIntoSession(request, voiceSession, abortController, idleTimeoutMs);
    await finishVoiceCapture(sessionId, voiceSession, response, deps);
    isCompleted = true;
  } catch (error) {
    await voiceSession.abort();
    logger.warn(`[watch-bridge] voice error for ${sessionId.slice(0, 12)}: ${errorMessage(error)}`);
    writeVoiceError(request, response, error);
  } finally {
    request.off('aborted', onClose);
    response.off('close', onClose);
    if (!isCompleted) await voiceSession.abort();
  }
}

export function createWatchVoiceHandler(deps: WatchVoiceDeps) {
  const idleTimeoutMs = deps.idleTimeoutMs ?? UPLOAD_IDLE_TIMEOUT_MS;
  let isVoiceInFlight = false;

  return async function handleWatchVoiceRequest(
    request: IncomingMessage,
    response: ServerResponse,
    rawUrl: string,
  ): Promise<void> {
    const { sessionId, isPartialsEnabled } = parseVoiceQuery(rawUrl);
    if (!sessionId) {
      response.writeHead(400, { 'Content-Type': 'text/plain; charset=ascii', Connection: 'close' });
      response.end('status=error\nerror=invalid session\nend=1\n');
      return;
    }
    const declaredBytes = Number.parseInt(String(request.headers['content-length'] ?? ''), 10);
    if (Number.isInteger(declaredBytes) && declaredBytes > MAX_VOICE_TOTAL_BYTES) {
      response.writeHead(413, { 'Content-Type': 'text/plain; charset=ascii', Connection: 'close' });
      response.end('status=error\nerror=payload too large\nend=1\n', () => request.destroy());
      return;
    }
    if (isVoiceInFlight) {
      response.writeHead(429, { 'Content-Type': 'text/plain; charset=ascii', Connection: 'close' });
      response.end('status=error\nerror=busy\nend=1\n');
      return;
    }
    isVoiceInFlight = true;
    try {
      await runVoiceUpload({ request, response, sessionId, isPartialsEnabled, deps, idleTimeoutMs });
    } finally {
      isVoiceInFlight = false;
    }
  };
}
