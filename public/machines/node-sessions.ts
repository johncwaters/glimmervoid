import { clearHeaderError, reportHeaderError } from '../action-status.ts';
import { getPhoneSessionId, getVisiblePhoneSessionId } from '../phone/phone-shell-gate.ts';
import { HOME_SERVER } from '../server-url.ts';
import { isSessionShown, onRemovalsChanged, requestSessionRemoval, sessionsUnderRemoval } from '../session-actions.ts';
import { onSessionCardsChanged } from '../session-card/card-registry.ts';
import { onUploadEnded, sessionsUploading } from '../session-upload.ts';
import { linkedMachines } from '../state/collections/machines.ts';
import { markStatusDirty } from '../status-paint.ts';
import { sessionServers } from '../state/session-servers.ts';
import { shownTraceSessionId, subscribeTrace } from '../trace-store.ts';
import { uiState } from '../ui-state-core.ts';
import { remoteRowIdOf } from './machines-core.ts';
import { connectNode, settleEveryNodeConnection, settleNodeConnection, startNodeConnections } from './node-connections.ts';

interface NodeSession {
  machineId: string;
  sessionId: string;
}

interface OpeningSession extends NodeSession {
  takesFocus: boolean;
  timer: ReturnType<typeof setTimeout>;
}

type SessionView = (sessionId: string, focus: { takesFocus: boolean }) => void;

const OPEN_DEADLINE_MS = 15_000;
const OPEN_ERROR_SOURCE = 'Open session';
const REMOVE_ERROR_SOURCE = 'Remove session';
const PHONE_DISPLAY_SCREEN = 'display';

let showInSessionView: SessionView = () => {};
let opening: OpeningSession | null = null;
let lastViewed: NodeSession | null = null;
const awaitedRemovals = new Map<string, NodeSession & { timer: ReturnType<typeof setTimeout> }>();

function rowIdOf({ machineId, sessionId }: NodeSession): string {
  return remoteRowIdOf(machineId, sessionId);
}

function connectedMachineOf(machineId: string) {
  return linkedMachines().find(({ machine }) => machine.id === machineId && machine.state === 'connected');
}

function nodeSessionOfRow(rowId: string): NodeSession | null {
  for (const { machine, sessions } of linkedMachines()) {
    if (machine.state !== 'connected') continue;
    const session = sessions.find(({ id }) => remoteRowIdOf(machine.id, id) === rowId);
    if (session) return { machineId: machine.id, sessionId: session.id };
  }
  return null;
}

function isReady({ machineId, sessionId }: NodeSession): boolean {
  return isSessionShown(sessionId) && sessionServers.serverOf(sessionId) === machineId;
}

function failOpening(target: OpeningSession): void {
  if (opening !== target) return;
  forgetNodeSession();
  const machineName = connectedMachineOf(target.machineId)?.machine.name ?? 'Its machine';
  reportHeaderError({ source: OPEN_ERROR_SOURCE, message: `${machineName} did not show that session in time. Press its row to try again.` });
}

function finishOpening(): void {
  if (!opening || !isReady(opening)) return;
  const { sessionId, takesFocus } = opening;
  clearTimeout(opening.timer);
  showInSessionView(sessionId, { takesFocus });
  opening = null;
  settleEveryNodeConnection();
  markStatusDirty(sessionId);
}

export function cancelNodeOpening(): void {
  if (!opening) return;
  clearTimeout(opening.timer);
  const { machineId, sessionId } = opening;
  opening = null;
  settleNodeConnection(machineId);
  markStatusDirty(sessionId);
}

export function forgetNodeSession(): void {
  cancelNodeOpening();
  lastViewed = null;
}

export function openNodeSession(target: NodeSession, { takesFocus } = { takesFocus: true }): void {
  cancelNodeOpening();
  clearHeaderError(OPEN_ERROR_SOURCE);
  const { machineId, sessionId } = target;
  if (sessionServers.isHeldByAnother(machineId, sessionId)) {
    reportHeaderError({ source: OPEN_ERROR_SOURCE, message: 'Another machine already has a session with this id, so this one stays closed.' });
    return;
  }
  lastViewed = { machineId, sessionId };
  const openingSession: OpeningSession = { machineId, sessionId, takesFocus, timer: setTimeout(() => failOpening(openingSession), OPEN_DEADLINE_MS) };
  opening = openingSession;
  connectNode(machineId);
  settleNodeConnection(machineId);
  markStatusDirty(sessionId);
  finishOpening();
}

export function openNodeRow(rowId: string): boolean {
  const target = nodeSessionOfRow(rowId);
  if (target) openNodeSession(target);
  return target !== null;
}

function failRemoval(rowId: string, { machineId }: NodeSession): void {
  awaitedRemovals.delete(rowId);
  settleNodeConnection(machineId);
  const machineName = connectedMachineOf(machineId)?.machine.name ?? 'Its machine';
  reportHeaderError({ source: REMOVE_ERROR_SOURCE, message: `${machineName} did not answer in time, so the session was not removed. Press Remove on its row to try again.` });
}

function finishRemovals(): void {
  for (const [rowId, awaited] of [...awaitedRemovals]) {
    if (!isReady(awaited)) continue;
    clearTimeout(awaited.timer);
    awaitedRemovals.delete(rowId);
    requestSessionRemoval(awaited.sessionId);
    settleNodeConnection(awaited.machineId);
  }
}

export function removeRow(rowId: string): void {
  const target = nodeSessionOfRow(rowId);
  if (target === null) {
    requestSessionRemoval(rowId);
    return;
  }
  if (awaitedRemovals.has(rowId)) return;
  if (sessionServers.isHeldByAnother(target.machineId, target.sessionId)) {
    reportHeaderError({ source: REMOVE_ERROR_SOURCE, message: 'Another machine already has a session with this id, so this one was not removed.' });
    return;
  }
  clearHeaderError(REMOVE_ERROR_SOURCE);
  awaitedRemovals.set(rowId, { ...target, timer: setTimeout(() => failRemoval(rowId, target), OPEN_DEADLINE_MS) });
  connectNode(target.machineId);
  settleNodeConnection(target.machineId);
  finishRemovals();
}

export function canOpenNodeRow(rowId: string): boolean {
  return nodeSessionOfRow(rowId) !== null;
}

export function reopenNodeSession(): boolean {
  if (opening) return true;
  if (!lastViewed || nodeSessionOfRow(rowIdOf(lastViewed)) === null) return false;
  openNodeSession(lastViewed);
  return true;
}

export function noteSessionViewed(sessionId: string): void {
  clearHeaderError(OPEN_ERROR_SOURCE);
  const server = sessionServers.serverOf(sessionId);
  lastViewed = server === HOME_SERVER ? null : { machineId: server, sessionId };
  if (opening?.sessionId !== sessionId) cancelNodeOpening();
}

export function isOpeningNodeSession(): boolean {
  return opening !== null;
}

export function openingRowId(): string | null {
  return opening && rowIdOf(opening);
}

export function lastViewedNodeRowId(): string | null {
  return lastViewed && rowIdOf(lastViewed);
}

export function rowIdOfSession(sessionId: string | null): string | null {
  if (sessionId === null) return null;
  const server = sessionServers.serverOf(sessionId);
  return server === HOME_SERVER ? sessionId : remoteRowIdOf(server, sessionId);
}

function isMachineInUse(machineId: string): boolean {
  if (opening?.machineId === machineId || [...awaitedRemovals.values()].some((awaited) => awaited.machineId === machineId)) return true;
  const { focusedSessionId, phoneScreen } = uiState.snapshot();
  const phoneSessionId = phoneScreen === PHONE_DISPLAY_SCREEN ? getPhoneSessionId() : getVisiblePhoneSessionId();
  const sessionIdsInUse = [focusedSessionId, phoneSessionId, shownTraceSessionId(), ...sessionsUnderRemoval(), ...sessionsUploading()];
  return sessionIdsInUse.some((sessionId) => sessionId !== null && sessionServers.serverOf(sessionId) === machineId);
}

export function wireNodeSessions(show: SessionView): void {
  showInSessionView = show;
  startNodeConnections(isMachineInUse);
  onSessionCardsChanged(() => {
    if (opening) queueMicrotask(finishOpening);
    if (awaitedRemovals.size > 0) queueMicrotask(finishRemovals);
  });
  uiState.subscribe(() => { setTimeout(settleEveryNodeConnection); });
  subscribeTrace(settleEveryNodeConnection);
  onRemovalsChanged(settleEveryNodeConnection);
  onUploadEnded(settleEveryNodeConnection);
}
