import type { ControlBroadcast } from './backend/backend-websockets.ts';
import { unrefTimer } from '../shared/timer-deps.ts';
import type { TraceAppended } from './trace/trace-record-store.ts';

const TRACE_CHANGE_COALESCE_MS = 250;

interface TraceAppendSource {
  on(event: 'trace-appended', listener: (payload: TraceAppended) => void): unknown;
}

interface TraceChangeBroadcastOptions {
  source: TraceAppendSource;
  broadcast: ControlBroadcast;
}

export function createTraceChangeBroadcast({
  source,
  broadcast,
}: TraceChangeBroadcastOptions) {
  const pendingBroadcastBySessionId = new Map<string, NodeJS.Timeout>();
  let isStopped = false;

  source.on('trace-appended', ({ id }) => {
    if (isStopped || !id) return;
    const pending = pendingBroadcastBySessionId.get(id);
    if (pending) clearTimeout(pending);
    const handle = setTimeout(() => {
      pendingBroadcastBySessionId.delete(id);
      if (isStopped) return;
      broadcast({ type: 'session-trace-changed', id });
    }, TRACE_CHANGE_COALESCE_MS);
    pendingBroadcastBySessionId.set(id, handle);
    unrefTimer(handle);
  });

  function stop(): void {
    isStopped = true;
    for (const handle of pendingBroadcastBySessionId.values()) clearTimeout(handle);
    pendingBroadcastBySessionId.clear();
  }

  return { stop };
}
