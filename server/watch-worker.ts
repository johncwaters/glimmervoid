import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { parentPort } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';

import { createCoalescedTimer } from '../shared/coalesce-timer.ts';
import { errorMessage } from '../shared/text.ts';
import { WatchRequest, openNativeWatch } from './watch-client.ts';
import type { StopWatching } from './watch-client.ts';

type WatchReport =
  | { kind: 'opened'; watchId: number }
  | { kind: 'event'; watchId: number; event: string; changedName: string | null }
  | { kind: 'failed'; watchId: number; reason: string }
  | { kind: 'unopened'; watchId: number; reason: string }
  | { kind: 'stalled' };

const STALLED_RESTART_MS = 100;

function workerPort(): MessagePort {
  if (!parentPort) throw new Error('the file watcher runs only as a worker thread');
  return parentPort;
}

function serve(): void {
  const port = workerPort();
  const stopByWatchId = new Map<number, StopWatching>();
  const unconfirmedWatchIds = new Set<number>();
  let stopRestartProbe: StopWatching | null = null;
  let isStalled = false;
  const confirmation = createCoalescedTimer({ mode: 'leading', delayMs: 0, run: confirmOpens });

  function report(watchReport: WatchReport): void {
    port.postMessage(watchReport);
  }

  function open({ watchId, realPath, isRecursive }: Extract<WatchRequest, { kind: 'open' }>): void {
    try {
      const isFolder = fs.statSync(realPath).isDirectory();
      if (isFolder) stopRestartProbe ??= openNativeWatch(realPath, false, { onEvent: () => {}, onFailed: () => {} });
      stopByWatchId.set(watchId, openNativeWatch(realPath, isRecursive, {
        onEvent: (event, changedName) => report({ kind: 'event', watchId, event, changedName }),
        onFailed: (reason) => report({ kind: 'failed', watchId, reason }),
      }));
      unconfirmedWatchIds.add(watchId);
    } catch (error) {
      report({ kind: 'unopened', watchId, reason: errorMessage(error) });
    }
    confirmation.schedule();
  }

  function stopOnceStreamRestarted(stop: StopWatching): void {
    const stoppingAt = performance.now();
    stop();
    if (performance.now() - stoppingAt > STALLED_RESTART_MS) isStalled = true;
  }

  function confirmOpens(): void {
    if (stopRestartProbe !== null) stopOnceStreamRestarted(stopRestartProbe);
    stopRestartProbe = null;
    if (isStalled) report({ kind: 'stalled' });
    if (!isStalled) for (const watchId of unconfirmedWatchIds) report({ kind: 'opened', watchId });
    unconfirmedWatchIds.clear();
    isStalled = false;
  }

  function close(watchId: number): void {
    const stop = stopByWatchId.get(watchId);
    if (stop === undefined) return;
    stopByWatchId.delete(watchId);
    stopOnceStreamRestarted(stop);
    if (isStalled) confirmation.schedule();
  }

  port.on('message', (message: unknown) => {
    const request = WatchRequest.parse(message);
    if (request.kind === 'open') {
      open(request);
      return;
    }
    close(request.watchId);
  });
}

serve();

export type { WatchReport };
