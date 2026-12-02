import { createMemo, createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { byteSizeText, twoUnitDurationText } from '#shared/display-text.ts';
import { clock } from '#shared/clock.ts';
import { anomalyCount, shouldShowHealthMonitor } from './health-monitor-core.ts';
import type { HealthAnomalies } from './health-monitor-core.ts';
import type { HealthSnapshot } from './health-monitor.ts';
import { mountIsland } from './ui/island.ts';
import { Pressable } from './ui/Pressable.tsx';
import type { createSyncedSignal } from './ui/store-signal.ts';

type SyncedSignal<Value> = ReturnType<typeof createSyncedSignal<Value>>;

export interface HealthMonitorState {
  snapshot: SyncedSignal<HealthSnapshot | null>;
  isDebugMode: SyncedSignal<boolean>;
}

interface HealthMonitorActions {
  requestSnapshot: () => void;
}

const STATE_ABBREVIATIONS: Record<string, string> = {
  DORMANT: 'DOR', INITIALIZING: 'INI', STARTING: 'STA',
  RUNNING: 'RUN', WAITING: 'WAI', IDLE: 'IDL',
  COMPLETE: 'CMP', DONE: 'DON', FAILED: 'FAI',
};

const NO_VALUE = String.fromCharCode(0x2014);

function bytesText(byteCount: number | null | undefined): string {
  if (byteCount == null) return NO_VALUE;
  return byteSizeText(byteCount, 'GB');
}

function uptimeText(seconds: number | null | undefined): string {
  if (seconds == null) return NO_VALUE;
  return twoUnitDurationText(seconds, { smallestUnit: 's', dropsZeroRemainder: false });
}

function readAgeText(readAtMs: number | null | undefined): string {
  if (readAtMs == null) return NO_VALUE;
  return `${uptimeText(Math.max(0, Math.round((clock.nowMs() - readAtMs) / 1000)))} ago`;
}

function anomalyLinesOf(anomalies: HealthAnomalies): string[] {
  const lines: string[] = [];
  if (anomalies.listenerMismatch) lines.push('Listener count mismatch: data WS listener leaked or missing');
  if (anomalies.orphanPty) lines.push('Orphan PTY: session has live PTY but state is DONE/FAILED/DORMANT');
  if (anomalies.destroyedReachable) lines.push('Destroyed session still reachable in sessions map');
  return lines;
}

function activeTimerNames(timers: Record<string, unknown>): string {
  return Object.entries(timers).filter(([, isActive]) => isActive).map(([name]) => name).join(',') || 'none';
}

function sessionFlagsText(session: HealthSnapshot['sessions']['list'][number]): string {
  const flags: string[] = [];
  if (session.destroyed) flags.push('destroyed');
  if (session.pendingRestart) flags.push('pendingRestart');
  return flags.join(' ');
}

function Stat(props: { label: string; children: JSX.Element }): JSX.Element {
  return <span class="health-stat"><span class="health-stat-label">{props.label}</span> {props.children}</span>;
}

function Row(props: { label: string; children: JSX.Element }): JSX.Element {
  return <div class="health-row"><span class="health-label">{props.label}</span><span class="health-mono">{props.children}</span></div>;
}

function HealthSummary(props: { snapshot: HealthSnapshot }): JSX.Element {
  const anomalies = createMemo(() => anomalyCount(props.snapshot.anomalies));
  return (
    <>
      <Stat label="Heap">{bytesText(props.snapshot.process.heapUsed)}</Stat>
      <Stat label="Memory">{bytesText(props.snapshot.process.rss)}</Stat>
      <Stat label="Buffers">{bytesText(props.snapshot.process.external)}</Stat>
      <Stat label="Handles">{props.snapshot.process.activeResources}</Stat>
      <Stat label="Headroom">{bytesText(props.snapshot.memoryGate?.headroomBytes)} / {props.snapshot.memoryGate?.heldStartCount ?? 0} held</Stat>
      <Stat label="Sessions">{props.snapshot.sessions.alivePty}/{props.snapshot.sessions.total}</Stat>
      <Stat label="Sockets">{props.snapshot.websockets.control}+{props.snapshot.websockets.data}</Stat>
      <Stat label="Uptime">{uptimeText(props.snapshot.uptimeSeconds)}</Stat>
      <Show when={anomalies() > 0}>
        <span class="health-anomaly">{anomalies()} {anomalies() === 1 ? 'anomaly' : 'anomalies'}</span>
      </Show>
    </>
  );
}

function HealthDetail(props: { snapshot: HealthSnapshot }): JSX.Element {
  const anomalyLines = createMemo(() => anomalyLinesOf(props.snapshot.anomalies));
  return (
    <>
      <Show when={anomalyLines().length > 0}>
        <div class="health-section health-section-warn">
          <div class="health-section-title">Anomalies</div>
          <For each={anomalyLines()}>{(line) => <div class="health-row">{line}</div>}</For>
        </div>
      </Show>
      <div class="health-section">
        <div class="health-section-title">Process</div>
        <div class="health-grid">
          <Row label="Heap used">{bytesText(props.snapshot.process.heapUsed)}</Row>
          <Row label="Heap total">{bytesText(props.snapshot.process.heapTotal)}</Row>
          <Row label="RSS">{bytesText(props.snapshot.process.rss)}</Row>
          <Row label="External">{bytesText(props.snapshot.process.external)}</Row>
          <Row label="Array buffers">{bytesText(props.snapshot.process.arrayBuffers)}</Row>
          <Row label="Active resources">{props.snapshot.process.activeResources}</Row>
          <Row label="Uptime">{uptimeText(props.snapshot.uptimeSeconds)}</Row>
        </div>
      </div>
      <div class="health-section">
        <div class="health-section-title">Memory gate</div>
        <div class="health-grid">
          <Row label="Headroom">{bytesText(props.snapshot.memoryGate?.headroomBytes)}</Row>
          <Row label="Read">{readAgeText(props.snapshot.memoryGate?.headroomReadAtMs)}</Row>
          <Row label="Starts held">{props.snapshot.memoryGate?.heldStartCount ?? 0}</Row>
        </div>
      </div>
      <div class="health-section">
        <div class="health-section-title">WebSockets</div>
        <div class="health-grid">
          <Row label="Control clients">{props.snapshot.websockets.control}</Row>
          <Row label="Data clients">{props.snapshot.websockets.data}</Row>
          <Row label="Tracked per session">{props.snapshot.websockets.dataPerSessionTotal}</Row>
        </div>
      </div>
      <div class="health-section">
        <div class="health-section-title">Sessions ({props.snapshot.sessions.total} total · {props.snapshot.sessions.alivePty} alive PTY)</div>
        <div class="health-row health-dim">Listeners {props.snapshot.sessions.totalDataListeners} · Output buffer {bytesText(props.snapshot.sessions.totalOutputBufferBytes)}</div>
        <table class="health-table">
          <thead>
            <tr>
              <th>Name</th><th>State</th><th>PID</th><th>Buffer</th><th>Entries</th><th>Listeners</th><th>Timers</th><th>Flags</th>
            </tr>
          </thead>
          <tbody>
            <For each={props.snapshot.sessions.list} keyed={false} fallback={<tr><td colspan="8" class="health-dim">No sessions</td></tr>}>
              {(session) => (
                <tr>
                  <td>{session().name}</td>
                  <td class="health-mono">{STATE_ABBREVIATIONS[session().state] || session().state}</td>
                  <td class="health-mono">{session().hasPty ? session().ptyPid : NO_VALUE}</td>
                  <td class="health-mono">{bytesText(session().outputBufferBytes)}</td>
                  <td class="health-mono">{session().outputBufferEntries}</td>
                  <td class="health-mono">{session().dataListenerCount}</td>
                  <td class="health-mono health-dim">{activeTimerNames(session().timers)}</td>
                  <td class="health-mono health-dim">{sessionFlagsText(session())}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </>
  );
}

function HealthMonitor(props: { state: HealthMonitorState; actions: HealthMonitorActions }): JSX.Element {
  const [isExpanded, setExpanded] = createSignal(false);
  const isShown = createMemo(() => shouldShowHealthMonitor(props.state.isDebugMode.read(), props.state.snapshot.read()?.anomalies));
  const toggleDetail = () => {
    const willExpand = !isExpanded();
    setExpanded(willExpand);
    if (willExpand) props.actions.requestSnapshot();
  };
  return (
    <div class="health-footer" data-expanded={String(isExpanded())} hidden={!isShown()}>
      <div class="health-summary">
        <Pressable class="health-toggle" aria-expanded={isExpanded() ? 'true' : 'false'} aria-controls="health-detail" onClick={toggleDetail}>
          <span class="health-chev" aria-hidden="true">{'▲'}</span>
          <span class="health-toggle-label">Health</span>
        </Pressable>
        <div class="health-stats">
          <Show when={props.state.snapshot.read()}>{(snapshot) => <HealthSummary snapshot={snapshot()} />}</Show>
        </div>
      </div>
      <div class="health-detail" id="health-detail" hidden={!isExpanded()}>
        <Show when={props.state.snapshot.read()}>{(snapshot) => <HealthDetail snapshot={snapshot()} />}</Show>
      </div>
    </div>
  );
}

export function mountHealthMonitorIsland(host: HTMLElement, state: HealthMonitorState, actions: HealthMonitorActions): void {
  mountIsland(host, () => <HealthMonitor state={state} actions={actions} />, { lifecycleHost: document.documentElement });
}
