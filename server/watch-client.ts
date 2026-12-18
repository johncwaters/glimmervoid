import fs from 'node:fs';
import { Worker } from 'node:worker_threads';

import { z } from 'zod';

import { errorMessage } from '../shared/text.ts';
import { watchWorkerPath } from './runtime-paths.ts';
import type { WatchReport } from './watch-worker.ts';

type StopWatching = () => void;

interface WatchListener {
  onEvent: (event: string, changedName: string | null) => void;
  onFailed: (reason: string) => void;
  onUnheard: () => void;
  onUnopened: (reason: string) => void;
}

const WatchId = z.number().int();

const WatchRequest = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('open'), watchId: WatchId, realPath: z.string(), isRecursive: z.boolean() }),
  z.strictObject({ kind: z.literal('close'), watchId: WatchId }),
]);

const WatchReportSchema: z.ZodType<WatchReport> = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('opened'), watchId: WatchId }),
  z.strictObject({ kind: z.literal('event'), watchId: WatchId, event: z.string(), changedName: z.string().nullable() }),
  z.strictObject({ kind: z.literal('failed'), watchId: WatchId, reason: z.string() }),
  z.strictObject({ kind: z.literal('unopened'), watchId: WatchId, reason: z.string() }),
  z.strictObject({ kind: z.literal('stalled') }),
]);

type WatchRequest = z.infer<typeof WatchRequest>;

function openNativeWatch(realPath: string, isRecursive: boolean, { onEvent, onFailed }: Pick<WatchListener, 'onEvent' | 'onFailed'>): StopWatching {
  const watcher = fs.watch(realPath, { persistent: false, recursive: isRecursive }, (event, changedName) => onEvent(event, changedName === null ? null : String(changedName)));
  watcher.on('error', (error) => onFailed(errorMessage(error)));
  return () => watcher.close();
}

const CAN_CLOSING_A_WATCH_STALL = process.platform === 'darwin';

interface WorkerWatch {
  realPath: string;
  isRecursive: boolean;
  listener: WatchListener;
  stopOnMainThread: StopWatching | null;
}

const watchById = new Map<number, WorkerWatch>();
let nextWatchId = 1;
let worker: Worker | null = null;
let isWorkerLost = false;

function tellEveryListenerOfUnheardChanges(): void {
  for (const { listener } of [...watchById.values()]) listener.onUnheard();
}

function followOnMainThread(watchId: number, watch: WorkerWatch): void {
  try {
    watch.stopOnMainThread = openNativeWatch(watch.realPath, watch.isRecursive, watch.listener);
  } catch (error) {
    watchById.delete(watchId);
    watch.listener.onUnopened(errorMessage(error));
  }
}

function leaveWorker(reason: string): void {
  if (isWorkerLost) return;
  isWorkerLost = true;
  worker = null;
  console.warn(`[watch] the file watcher thread stopped (${reason}); files are followed on the main thread until Glimmervoid restarts, so a stalled macOS file event service can freeze it`);
  for (const [watchId, watch] of [...watchById]) followOnMainThread(watchId, watch);
  tellEveryListenerOfUnheardChanges();
}

function takeReport(message: unknown): void {
  const parsed = WatchReportSchema.safeParse(message);
  if (!parsed.success) return;
  const report = parsed.data;
  if (report.kind === 'stalled') {
    tellEveryListenerOfUnheardChanges();
    return;
  }
  const listener = watchById.get(report.watchId)?.listener;
  if (listener === undefined) return;
  switch (report.kind) {
    case 'opened':
      listener.onUnheard();
      return;
    case 'event':
      listener.onEvent(report.event, report.changedName);
      return;
    case 'failed':
      listener.onFailed(report.reason);
      return;
    case 'unopened':
      watchById.delete(report.watchId);
      listener.onUnopened(report.reason);
  }
}

function startWorker(): Worker {
  const started = new Worker(watchWorkerPath);
  started.on('message', takeReport);
  started.on('error', (error: unknown) => leaveWorker(errorMessage(error)));
  started.on('exit', (exitCode) => leaveWorker(`exit code ${exitCode}`));
  started.unref();
  return started;
}

function runningWorker(): Worker | null {
  if (!CAN_CLOSING_A_WATCH_STALL || isWorkerLost) return null;
  try {
    worker ??= startWorker();
  } catch (error) {
    leaveWorker(errorMessage(error));
  }
  return worker;
}

function send(request: WatchRequest): void {
  worker?.postMessage(request);
}

function openWatch(realPath: string, isRecursive: boolean, listener: WatchListener): StopWatching {
  if (runningWorker() === null) return openNativeWatch(realPath, isRecursive, listener);
  fs.accessSync(realPath, fs.constants.R_OK);
  const watchId = nextWatchId;
  nextWatchId += 1;
  const watch: WorkerWatch = { realPath, isRecursive, listener, stopOnMainThread: null };
  watchById.set(watchId, watch);
  send({ kind: 'open', watchId, realPath, isRecursive });
  return () => {
    if (!watchById.delete(watchId)) return;
    if (watch.stopOnMainThread !== null) {
      watch.stopOnMainThread();
      return;
    }
    send({ kind: 'close', watchId });
  };
}

export { WatchRequest, openNativeWatch, openWatch };
export type { StopWatching };
