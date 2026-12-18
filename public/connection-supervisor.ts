import { HANDSHAKE_DEADLINE_MS, HEARTBEAT_INTERVAL_MS, decideConnectionActions } from './connection-supervisor-core.ts';
import type { ConnectionAction, ConnectionEvent, SupervisorState, TenantWakeStatus } from './connection-supervisor-core.ts';
import { abandonControlSocket, dropLiveControlRace, onControlSocketChange, probeControl, raceControlHandshake, raceLiveControlSocket, readLastAdoptedHandshake, replaceControlSocket, reportDashboardTelemetry, reportEveryLineToServerLog } from './control-ws.ts';
import { noteOutageStart, reportRecovery } from './reconnect-report-core.ts';
import type { Outage } from './reconnect-report-core.ts';
import { offlinePageKind } from './offline-page-kind-core.ts';
import { reportTerminalColors } from './terminal-color-report.ts';
import { startWakeTimeline, noteWakeMark, noteNetworkMark } from './wake-timeline.ts';
import { holdTerminalInputDuringWakeCheck, releaseHeldTerminalInput } from './session-card/terminal.ts';
import { flushAllPendingTerminalDrafts } from './session-card/terminal-input.ts';
import { closeEveryTerminalUntilShown, onTerminalHandshakeOverdue, reconnectShownTerminals } from './session-card/terminal-data-socket.ts';
import { clock } from '#shared/clock.ts';
import { DOORMAN_WAKE_POLL_HEADER, DoormanWakeStatus } from '#shared/contracts/doorman.ts';

const SLOW_RECONNECT_MS = 2000;
let supervisorState: SupervisorState = { isVisible: document.visibilityState === 'visible', isFrozen: false, isProbing: false, isRacingLiveControl: false, isReplacing: false, isCheckingWake: false, isTenantWaking: false };
let hiddenSinceMs = document.visibilityState === 'visible' ? null : clock.nowMs();
let heartbeatTimer: number | null = null;
let handshakeTimer: number | null = null;
let wakeCheckTimer: number | null = null;
const connectionReturnListeners = new Set<() => void>();
let tenantWakingListener: (isWaking: boolean) => void = () => {};
let currentOutage: Outage | null = null;
let outageAwaitingLiveSocketVerdict: Outage | null = null;
let hasControlEverOpened = false;

async function readTenantWakeStatus(): Promise<TenantWakeStatus> {
  const response = await fetch('/', { headers: { accept: 'application/json', [DOORMAN_WAKE_POLL_HEADER]: '1' }, credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(HANDSHAKE_DEADLINE_MS) });
  if (response.status === 204) return 'awake';
  if (response.status !== 202) return 'unknown';
  return DoormanWakeStatus.safeParse(await response.json()).success ? 'waking' : 'unknown';
}

function checkTenantWake() {
  void readTenantWakeStatus().catch((): TenantWakeStatus => 'unknown').then((status) => dispatchConnectionEvent({ kind: 'tenant-wake-status', status }));
}

function scheduleWakeCheck(inMs: number) {
  if (wakeCheckTimer !== null) window.clearTimeout(wakeCheckTimer);
  wakeCheckTimer = window.setTimeout(() => {
    wakeCheckTimer = null;
    dispatchConnectionEvent({ kind: 'wake-check-due' });
  }, inMs);
}

function cancelHeartbeat() {
  if (heartbeatTimer !== null) window.clearTimeout(heartbeatTimer);
  heartbeatTimer = null;
}

function scheduleHeartbeat(inMs: number) {
  cancelHeartbeat();
  const dueAtMs = clock.nowMs() + inMs;
  heartbeatTimer = window.setTimeout(() => {
    heartbeatTimer = null;
    dispatchConnectionEvent({ kind: 'heartbeat-due', lateByMs: clock.nowMs() - dueAtMs });
  }, inMs);
}

function cancelHandshakeDeadline() {
  if (handshakeTimer !== null) window.clearTimeout(handshakeTimer);
  handshakeTimer = null;
}

function probeKeepingLateAnswer(deadlineMs: number, isAnnounced: boolean) {
  let isPastDeadline = false;
  const deadlineTimer = window.setTimeout(() => {
    isPastDeadline = true;
    dispatchConnectionEvent({ kind: 'pong-missed' });
  }, deadlineMs);
  void probeControl(HEARTBEAT_INTERVAL_MS, isAnnounced).then((isAnswered) => {
    window.clearTimeout(deadlineTimer);
    if (isAnswered) {
      dispatchConnectionEvent({ kind: 'pong' });
      return;
    }
    if (!isPastDeadline) dispatchConnectionEvent({ kind: 'pong-missed' });
  });
}

function runConnectionAction(action: ConnectionAction) {
  switch (action.kind) {
    case 'probe-control':
      probeKeepingLateAnswer(action.deadlineMs, action.isAnnounced);
      return;
    case 'replace-control':
      replaceControlSocket();
      return;
    case 'race-control':
      raceControlHandshake();
      return;
    case 'race-live-control':
      raceLiveControlSocket();
      return;
    case 'drop-control-race':
      currentOutage = null;
      outageAwaitingLiveSocketVerdict = null;
      cancelHandshakeDeadline();
      dropLiveControlRace();
      return;
    case 'close-sockets':
      cancelHandshakeDeadline();
      abandonControlSocket();
      closeEveryTerminalUntilShown();
      return;
    case 'reconnect-shown-terminals':
      reconnectShownTerminals();
      return;
    case 'hold-input':
      holdTerminalInputDuringWakeCheck();
      return;
    case 'release-input':
      releaseHeldTerminalInput();
      return;
    case 'schedule-heartbeat':
      scheduleHeartbeat(action.inMs);
      return;
    case 'cancel-heartbeat':
      cancelHeartbeat();
      return;
    case 'check-tenant-wake':
      checkTenantWake();
      return;
    case 'schedule-wake-check':
      scheduleWakeCheck(action.inMs);
      return;
    case 'show-tenant-waking':
      tenantWakingListener(action.isWaking);
      return;
  }
}

function reportRecoveredOutage() {
  const outage = currentOutage;
  const adopted = readLastAdoptedHandshake();
  currentOutage = null;
  if (!outage || !adopted) return;
  const recovery = reportRecovery(outage, adopted, clock.nowMs(), offlinePageKind(location.hostname));
  reportEveryLineToServerLog('dashboard', `connection: outage ended after ${recovery.ms_to_connected} ms, trigger ${recovery.trigger}, handshake ${recovery.handshake_ms} ms, ${recovery.handshake_attempts} attempts`);
  if (recovery.ms_to_connected >= SLOW_RECONNECT_MS) reportDashboardTelemetry('dashboard_reconnected', recovery);
}

function noteDashboardOutage(event: ConnectionEvent, actions: readonly ConnectionAction[]): Outage | null {
  const hadOutage = currentOutage !== null;
  currentOutage = noteOutageStart(currentOutage, event, actions, clock.nowMs());
  return hadOutage ? null : currentOutage;
}
function logOutageBeganAfterReplacingDeadSocket(outage: Outage) {
  reportEveryLineToServerLog('dashboard', `connection: outage began, trigger ${outage.trigger}`);
}

function logHeldOutageBegan() {
  const heldOutage = outageAwaitingLiveSocketVerdict;
  outageAwaitingLiveSocketVerdict = null;
  if (heldOutage) logOutageBeganAfterReplacingDeadSocket(heldOutage);
}

function isLiveSocketGone(event: ConnectionEvent, actions: readonly ConnectionAction[]): boolean {
  return event.kind === 'control-closed' || actions.some((action) => action.kind === 'replace-control' || action.kind === 'close-sockets');
}

function logOutageBeganOnceLiveSocketIsJudged(event: ConnectionEvent, actions: readonly ConnectionAction[], beganOutage: Outage | null) {
  if (beganOutage && actions.some((action) => action.kind === 'race-live-control')) {
    outageAwaitingLiveSocketVerdict = beganOutage;
    return;
  }
  if (beganOutage) logOutageBeganAfterReplacingDeadSocket(beganOutage);
  if (isLiveSocketGone(event, actions)) logHeldOutageBegan();
}

function dispatchConnectionEvent(event: ConnectionEvent) {
  const decision = decideConnectionActions(supervisorState, event);
  supervisorState = decision.state;
  const beganOutage = hasControlEverOpened ? noteDashboardOutage(event, decision.actions) : null;
  if (event.kind === 'control-opened') {
    logHeldOutageBegan();
    reportRecoveredOutage();
    hasControlEverOpened = true;
  }
  for (const action of decision.actions) runConnectionAction(action);
  logOutageBeganOnceLiveSocketIsJudged(event, decision.actions, beganOutage);
  if (event.kind === 'shown' || event.kind === 'control-opened') connectionReturnListeners.forEach((listener) => { listener(); });
}

function noteVisibilityChange() {
  if (document.visibilityState !== 'visible') {
    flushAllPendingTerminalDrafts();
    hiddenSinceMs = clock.nowMs();
    dispatchConnectionEvent({ kind: 'hidden' });
    return;
  }
  const hiddenForMs = hiddenSinceMs === null ? 0 : clock.nowMs() - hiddenSinceMs;
  hiddenSinceMs = null;
  startWakeTimeline('shown', hiddenForMs);
  dispatchConnectionEvent({ kind: 'shown', hiddenForMs });
}

function noteControlSocketChange(change: 'connecting' | 'opened' | 'closed') {
  cancelHandshakeDeadline();
  noteWakeMark(`control-${change}`);
  if (change === 'connecting') {
    handshakeTimer = window.setTimeout(() => {
      handshakeTimer = null;
      dispatchConnectionEvent({ kind: 'handshake-overdue' });
    }, HANDSHAKE_DEADLINE_MS);
    return;
  }
  if (change === 'opened') reportTerminalColors();
  dispatchConnectionEvent({ kind: change === 'opened' ? 'control-opened' : 'control-closed' });
}

function noteResume() {
  startWakeTimeline('resumed', hiddenSinceMs === null ? 0 : clock.nowMs() - hiddenSinceMs);
  dispatchConnectionEvent({ kind: 'resumed' });
}

function watchNetworkChanges() {
  const networkInformation: unknown = Reflect.get(navigator, 'connection');
  if (!(networkInformation instanceof EventTarget)) return;
  networkInformation.addEventListener('change', () => {
    noteNetworkMark('link');
    dispatchConnectionEvent({ kind: 'network-changed' });
  });
}

export function onConnectionReturn(listener: () => void): () => void {
  connectionReturnListeners.add(listener);
  return () => { connectionReturnListeners.delete(listener); };
}

export function onTenantWakingChange(listener: (isWaking: boolean) => void) {
  tenantWakingListener = listener;
}

export function superviseConnection() {
  onControlSocketChange(noteControlSocketChange);
  onTerminalHandshakeOverdue(() => dispatchConnectionEvent({ kind: 'network-changed' }));
  document.addEventListener('visibilitychange', noteVisibilityChange);
  document.addEventListener('freeze', () => dispatchConnectionEvent({ kind: 'frozen' }));
  document.addEventListener('resume', noteResume);
  window.addEventListener('pagehide', (event) => {
    flushAllPendingTerminalDrafts();
    if (event.persisted) dispatchConnectionEvent({ kind: 'frozen' });
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) noteResume();
  });
  window.addEventListener('online', () => {
    noteNetworkMark('online');
    dispatchConnectionEvent({ kind: 'network-changed' });
  });
  window.addEventListener('offline', () => noteNetworkMark('offline'));
  watchNetworkChanges();
}
