import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Session } from '../../session/sessions.ts';
import type { SessionEndCause } from '../../shared/contracts/telemetry.ts';
import { removeSessionTempFolder } from '../session-temp/session-temp.ts';
import { awaitBounded } from '../core/shutdown-core.ts';
import { firstLine } from '../core/text-core.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import { createAwakeTimeoutFn } from '../awake-timer.ts';
import type { ClearTimeoutFn, SetTimeoutFn } from '../../shared/timer-deps.ts';

const JOB_RESULT_FILENAME = 'result.json';

const ABORT_REAP_CAP_MS = 3000;

interface SpawnGate {
  run: (task: () => unknown, options?: { claimant?: Session; isStillWanted?: () => boolean; admissionTimeoutMs?: number }) => Promise<unknown>;
}

async function awaitSessionExit(sess: Session, { signal = null, spawnGate = null }: {
  signal?: AbortSignal | null;
  spawnGate?: SpawnGate | null;
} = {}): Promise<string | null> {
  let onAbort: (() => void) | null = null;
  try {
    return await new Promise<string | null>((resolve, reject) => {
      let settled = false;
      const done = (earlyExit: string | null = null) => { if (settled) return; settled = true; resolve(earlyExit); };
      const fail = (error: unknown) => { if (settled) return; settled = true; reject(error); };
      sess.on('exit', ({ earlyExit = null }: { earlyExit?: string | null } = {}) => done(earlyExit));
      sess.on('error', fail);
      if (signal) {
        onAbort = () => {
          try { sess.destroy(); } catch {  }
          if (!sess._killReap) { done(); return; }
          void awaitBounded([sess._killReap], { capMs: ABORT_REAP_CAP_MS }).then(() => done(), () => done());
        };
        if (signal.aborted) onAbort();
        if (!signal.aborted) signal.addEventListener('abort', onAbort, { once: true });
      }
      const run = () => (signal?.aborted ? undefined : sess.start());
      const activeSpawnGate = spawnGate;
      const started = activeSpawnGate ? activeSpawnGate.run(run, { claimant: sess }) : Promise.resolve().then(run);
      started.catch(fail);
    });
  } finally {
    if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {  } }
  }
}

async function raceWithAbort<T>({
  start, timeoutMs, onTimeout, onEmpty,
  setTimeoutFn = createAwakeTimeoutFn(), clearTimeoutFn = DEFAULT_TIMER_FNS.clearTimeoutFn,
  onPending = null,
}: {
  start: (signal: AbortSignal) => Promise<T | null | undefined>;
  timeoutMs: number;
  onTimeout: () => T;
  onEmpty: () => T;

  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  onPending?: ((promise: Promise<unknown>) => void) | null;
}): Promise<T> {
  const controller = new AbortController();
  let handle: NodeJS.Timeout | null = null;
  const timeout = new Promise<T>((resolve) => {
    handle = setTimeoutFn(() => {
      controller.abort();
      resolve(onTimeout());
    }, timeoutMs);
    unrefTimer(handle);
  });
  const started = start(controller.signal);

  if (typeof onPending === 'function') onPending(started);
  const result = await Promise.race([started, timeout]);
  if (handle) clearTimeoutFn(handle);
  return result || onEmpty();
}

function drainPending(pending: Promise<unknown> | null | undefined, { capMs = ABORT_REAP_CAP_MS + 500 }: {
  capMs?: number;
} = {}): Promise<void> {
  if (!pending) return Promise.resolve();
  return awaitBounded([pending], { capMs }).then(() => {});
}

interface JobResultFile {
  path: string;
  cleanup(): Promise<void>;
}

async function createJobResultFile(prefix: unknown): Promise<JobResultFile> {
  const safePrefix = String(prefix).replace(/[^\w.-]+/g, '-');
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `${safePrefix}-`));
  return {
    path: path.join(dir, JOB_RESULT_FILENAME),
    async cleanup() {
      try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch {  }
    },
  };
}

interface ResultFileOutcome {
  ok?: boolean;
  kind?: string;
  reason?: string;
  verdict: string;
  summary: string;
  [key: string]: unknown;
}

type ResultDecorator = (parsed: Record<string, unknown>) => Record<string, unknown>;
type ResultValidator = (parsed: Record<string, unknown>) => { ok?: boolean; verdict: string; summary: string } | null | undefined;

function readResultFile(
  resultPath: string,
  allowed: Set<string> | null,
  decorate: ResultDecorator | null = null,
  { maxBytes = null, validate = null }: { maxBytes?: number | null; validate?: ResultValidator | null } = {},
): ResultFileOutcome {
  if (allowed && validate) throw new TypeError('readResultFile accepts allowed or validate, not both');
  const failedRead = (kind: string, reason: string): ResultFileOutcome => (
    { ok: false, kind, reason, verdict: 'ERROR', summary: reason }
  );
  try {
    const fileDescriptor = fs.openSync(resultPath, 'r');
    const chunks: Buffer[] = [];
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let totalBytesRead = 0;
    try {
      while (true) {
        const bytesRead = fs.readSync(fileDescriptor, chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        totalBytesRead += bytesRead;
        if (maxBytes !== null && totalBytesRead > maxBytes) {
          return failedRead('too-large', 'result file is too large');
        }
        chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
      }
    } finally {
      fs.closeSync(fileDescriptor);
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return failedRead('invalid-json', 'invalid JSON in result file');
    }
    if (validate) {
      const validated = validate(obj);
      if (validated && validated.ok !== false) return { ...validated };
      return failedRead('rejected', validated?.summary || 'result file was rejected');
    }
    const verdict = String(obj.verdict || '').toUpperCase();
    if (!allowed?.has(verdict)) return failedRead('rejected', 'invalid verdict in result file');
    const result = { verdict, summary: String(obj.summary || '') };
    if (!decorate) return result;
    return { ...result, ...decorate(obj) };
  } catch {
    return failedRead('missing', 'no result file');
  } finally {
    try { fs.rmSync(resultPath, { force: true }); } catch {  }
  }
}

type RecordLane = (sessionId: string, lane: string, vendor?: string) => void;

interface RegisterableSession {
  on(event: 'claude-session-id', listener: (payload: { id: string; vendor?: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: () => void): unknown;
  destroy: (cause?: SessionEndCause) => void;
  readonly hasLivePty?: boolean;
  _awaitPendingReaps?: () => Promise<void> | null;
}

function registerEphemeralSession({ map, id, sess, closeSessionDataClients, logPrefix, name, recordLane = null, staysAfter = () => false }: {
  map: Map<string, unknown>;
  id: string;
  sess: RegisterableSession;
  closeSessionDataClients: (id: string) => void;
  logPrefix: string;
  name: string;
  recordLane?: RecordLane | null;
  staysAfter?: (stop: 'exit' | 'server-stop') => boolean;
}): void {
  map.set(id, sess);

  if (typeof recordLane === 'function') {
    sess.on('claude-session-id', ({ id: claudeSessionId, vendor }) => recordLane(claudeSessionId, logPrefix, vendor));
  }
  sess.on('error', (err) => console.error(`[${logPrefix} ${name}] error: ${err.message}`));
  const removeFromMap = () => {
    if (map.get(id) === sess) {
      map.delete(id);
      closeSessionDataClients(id);
    }
  };
  const releaseAfterListeners = () => {
    if (staysAfter('exit')) return;
    removeFromMap();
    setImmediate(() => sess.destroy());
  };
  sess.on('exit', releaseAfterListeners);
  sess.on('error', () => {
    if (sess.hasLivePty !== false) return;
    releaseAfterListeners();
  });
  let hasScheduledTempFolderRemoval = false;
  const removeTempFolderAfterReap = () => {
    if (hasScheduledTempFolderRemoval) return;
    hasScheduledTempFolderRemoval = true;
    void Promise.resolve(sess._awaitPendingReaps?.())
      .catch(() => {})
      .then(() => {
        if (map.has(id)) return;
        return removeSessionTempFolder(id);
      });
  };
  const origDestroy = sess.destroy.bind(sess);
  sess.destroy = (cause) => {
    const isPausedForRestart = cause === 'server_stopped' && staysAfter('server-stop');
    origDestroy(isPausedForRestart ? cause : undefined);
    removeFromMap();
    if (!isPausedForRestart) removeTempFolderAfterReap();
  };
}

export { awaitSessionExit, createJobResultFile, drainPending, firstLine, raceWithAbort, readResultFile, registerEphemeralSession };
export type { JobResultFile, RecordLane, ResultFileOutcome, SpawnGate };
