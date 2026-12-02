import { sendControlMsg } from './control-ws.ts';
import { latestHealthSnapshot, onHealthSnapshot } from './state/collections/health.ts';
import type { HealthAnomalies } from './health-monitor-core.ts';
import { createSyncedSignal } from './ui/store-signal.ts';
import { mountHealthMonitorIsland } from './HealthMonitor.tsx';
import type { HealthMonitorState } from './HealthMonitor.tsx';

interface HealthSession {
  name: string;
  state: string;
  hasPty: boolean;
  ptyPid: number | null;
  outputBufferBytes: number;
  outputBufferEntries: number;
  dataListenerCount: number;
  destroyed: boolean;
  pendingRestart: boolean;
  timers: Record<string, unknown>;
}

export interface HealthSnapshot {
  uptimeSeconds: number;
  process: {
    rss: number;
    heapUsed: number;
    heapTotal: number;
    external: number;
    arrayBuffers: number;
    activeResources: number;
  };
  sessions: {
    total: number;
    alivePty: number;
    totalDataListeners: number;
    totalOutputBufferBytes: number;
    list: HealthSession[];
  };
  memoryGate?: { headroomBytes: number | null; headroomReadAtMs: number | null; heldStartCount: number };
  websockets: { control: number; data: number; dataPerSessionTotal: number };
  anomalies: HealthAnomalies;
}

const state: HealthMonitorState = {
  snapshot: createSyncedSignal<HealthSnapshot | null>(latestHealthSnapshot()),
  isDebugMode: createSyncedSignal(false),
};

let isMounted = false;

export function setHealthMonitorDebugMode(on: boolean) {
  state.isDebugMode.update(on);
}

export function mountHealthMonitor(parent: HTMLElement) {
  if (isMounted) return;
  isMounted = true;
  mountHealthMonitorIsland(parent, state, { requestSnapshot: () => sendControlMsg({ type: 'request-health-snapshot' }) });
}

onHealthSnapshot(() => {
  state.snapshot.update(latestHealthSnapshot());
});
