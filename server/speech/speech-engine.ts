import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { SpeechTranscribeReply, WhisperModel } from '../../shared/contracts/speech.ts';
import { spawn } from '../child-process-safe.ts';
import { serverArgsFor, spokenTextOf } from './core/speech-engine-core.ts';
import type { SpeechInstaller } from './speech-install.ts';

const IDLE_STOP_MS = 5 * 60_000;
const HEALTH_CHECK_GAP_MS = 100;
const HEALTH_CHECK_LIMIT = 300;
const HEALTH_CHECK_TIMEOUT_MS = 1000;
const INFERENCE_TIMEOUT_MS = 120_000;
const MAX_ENGINE_THREADS = 4;
const LOOPBACK_HOST = '127.0.0.1';
const REQUEST_PATH_BYTES = 24;

interface SpeechEngineOptions {
  installer: Pick<SpeechInstaller, 'findServerBinary' | 'modelPathOf' | 'readStatus'>;
  readModel: () => WhisperModel;
  launchServer?: (binaryPath: string, args: string[]) => ChildProcess;
  idleStopMs?: number;
}

interface SpeechEngine {
  transcribe(wav: Uint8Array, language: string): Promise<SpeechTranscribeReply>;
  stop(): void;
}

interface ServingEngine {
  child: ChildProcess;
  model: WhisperModel;
  url: string;
}

function launchWhisperServer(binaryPath: string, args: string[]): ChildProcess {
  return spawn(binaryPath, args, { cwd: path.dirname(binaryPath), stdio: 'ignore' });
}

function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, LOOPBACK_HOST, () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

function pauseFor(durationMs: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, durationMs); });
}

async function isHealthy(url: string): Promise<boolean> {
  const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS) }).catch(() => null);
  return response?.ok === true;
}

function createSpeechEngine({ installer, readModel, launchServer = launchWhisperServer, idleStopMs = IDLE_STOP_MS }: SpeechEngineOptions): SpeechEngine {
  let serving: ServingEngine | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRequest: Promise<unknown> = Promise.resolve();
  let stopCount = 0;
  let isClosed = false;

  function stop() {
    isClosed = true;
    stopChild();
  }

  function stopChild() {
    stopCount += 1;
    clearTimeout(idleTimer);
    const stopped = serving;
    serving = null;
    stopped?.child.kill();
  }

  async function startServing(model: WhisperModel): Promise<ServingEngine | null> {
    const stopCountAtAsk = stopCount;
    if (isClosed) return null;
    const binaryPath = await installer.findServerBinary();
    if (binaryPath === null) return null;
    const port = await pickFreePort();
    const threadCount = Math.min(MAX_ENGINE_THREADS, os.availableParallelism());
    const requestPath = `/${randomBytes(REQUEST_PATH_BYTES).toString('hex')}`;
    if (stopCount !== stopCountAtAsk) return null;
    const child = launchServer(binaryPath, serverArgsFor({ weightsPath: installer.modelPathOf(model), port, requestPath, threadCount }));
    const started: ServingEngine = { child, model, url: `http://${LOOPBACK_HOST}:${port}${requestPath}` };
    let hasExited = false;
    const noteExit = () => {
      hasExited = true;
      if (serving === started) serving = null;
    };
    child.once('exit', noteExit);
    child.once('error', noteExit);
    for (let checkCount = 0; checkCount < HEALTH_CHECK_LIMIT && !hasExited && stopCount === stopCountAtAsk; checkCount += 1) {
      if (await isHealthy(started.url) && stopCount === stopCountAtAsk) return started;
      await pauseFor(HEALTH_CHECK_GAP_MS);
    }
    child.kill();
    return null;
  }

  async function servingFor(model: WhisperModel): Promise<ServingEngine | null> {
    if (serving && serving.model !== model) stopChild();
    if (serving) return serving;
    serving = await startServing(model);
    return serving;
  }

  async function infer(engine: ServingEngine, wav: Uint8Array, language: string): Promise<SpeechTranscribeReply> {
    const form = new FormData();
    form.set('file', new Blob([wav.slice()], { type: 'audio/wav' }), 'phrase.wav');
    form.set('response_format', 'json');
    form.set('temperature', '0.0');
    form.set('language', language);
    const response = await fetch(`${engine.url}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(INFERENCE_TIMEOUT_MS) }).catch(() => null);
    if (!response?.ok) return { trouble: 'engine-failed' };
    const reply = await response.json().catch(() => null) as { text?: unknown } | null;
    if (typeof reply?.text !== 'string') return { trouble: 'engine-failed' };
    return { text: spokenTextOf(reply.text) };
  }

  async function transcribeNow(wav: Uint8Array, language: string): Promise<SpeechTranscribeReply> {
    clearTimeout(idleTimer);
    const model = readModel();
    const status = await installer.readStatus(model);
    if (status.phase !== 'ready') return { trouble: 'not-installed' };
    const engine = await servingFor(model).catch(() => null);
    if (!engine) return { trouble: 'engine-failed' };
    const reply = await infer(engine, wav, language);
    idleTimer = setTimeout(stopChild, idleStopMs);
    idleTimer.unref();
    return reply;
  }

  function transcribe(wav: Uint8Array, language: string): Promise<SpeechTranscribeReply> {
    const reply = lastRequest.then(() => transcribeNow(wav, language));
    lastRequest = reply.catch(() => {});
    return reply.catch((): SpeechTranscribeReply => ({ trouble: 'engine-failed' }));
  }

  return { transcribe, stop };
}

export { createSpeechEngine };
