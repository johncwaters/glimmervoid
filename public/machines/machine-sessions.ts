import type { LinkedMachine } from '#shared/contracts/machines.ts';
import { remoteRowIdOf } from '#shared/session-link.ts';
import { clearHeaderError, reportHeaderError } from '../action-status.ts';
import { getPhoneSessionId, getVisiblePhoneSessionId } from '../phone/phone-shell-gate.ts';
import { HOME_SERVER } from '../server-url.ts';
import { ADD_SESSION_ERROR_SOURCE, isSessionShown, onRemovalsChanged, quickAddSession, requestSessionRemoval, sessionsUnderRemoval } from '../session-actions.ts';
import { onSessionCardsChanged, sessionUIs } from '../session-card/card-registry.ts';
import { onUploadEnded, sessionsUploading } from '../session-upload.ts';
import { linkedMachines } from '../state/collections/machines.ts';
import { markStatusDirty } from '../status-paint.ts';
import { sessionServers } from '../state/session-servers.ts';
import { shownTraceSessionId, subscribeTrace } from '../trace-store.ts';
import { uiState } from '../ui-state-core.ts';
import { wakeMachine } from './machine-wake.ts';
import { connectMachine, settleEveryMachineConnection, settleMachineConnection, startMachineConnections } from './machine-connections.ts';

interface MachineSession {
  machineId: string;
  sessionId: string;
}

interface OpeningSession extends MachineSession {
  takesFocus: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface MachineStep extends MachineSession {
  errorSource: string;
  heldText: string;
  overdueText: string;
  run: () => void;
}

interface AwaitedStep extends MachineStep {
  timer: ReturnType<typeof setTimeout>;
}

type SessionView = (sessionId: string, focus: { takesFocus: boolean }) => void;

const OPEN_DEADLINE_MS = 15_000;
const OPEN_ERROR_SOURCE = 'Open session';
const REMOVE_ERROR_SOURCE = 'Remove session';
const PHONE_DISPLAY_SCREEN = 'display';

let showInSessionView: SessionView = () => {};
const machineHolds = new Set<{ machineId: string }>();
let opening: OpeningSession | null = null;
let lastViewed: MachineSession | null = null;
const awaitedSteps = new Map<string, AwaitedStep>();

function rowIdOf({ machineId, sessionId }: MachineSession): string {
  return remoteRowIdOf(machineId, sessionId);
}

function connectedMachineOf(machineId: string) {
  return linkedMachines().find(({ machine }) => machine.id === machineId && machine.state === 'connected' && machine.canOpenFrame !== false);
}

function machineSessionOfRow(rowId: string, isReachable = ({ state, canOpenFrame }: LinkedMachine): boolean => state === 'connected' && canOpenFrame !== false): MachineSession | null {
  for (const { machine, sessions } of linkedMachines()) {
    if (!isReachable(machine)) continue;
    const session = sessions.find(({ id }) => remoteRowIdOf(machine.id, id) === rowId);
    if (session) return { machineId: machine.id, sessionId: session.id };
  }
  return null;
}

function isReady({ machineId, sessionId }: MachineSession): boolean {
  return isSessionShown(sessionId) && sessionServers.serverOf(sessionId) === machineId;
}

function failOpening(target: OpeningSession): void {
  if (opening !== target) return;
  forgetMachineSession();
  const machineName = connectedMachineOf(target.machineId)?.machine.name ?? 'Its machine';
  reportHeaderError({ source: OPEN_ERROR_SOURCE, message: `${machineName} did not show that session in time. Press its row to try again.` });
}

function finishOpening(): void {
  if (!opening || !isReady(opening)) return;
  const { sessionId, takesFocus, timer } = opening;
  if (timer !== null) clearTimeout(timer);
  showInSessionView(sessionId, { takesFocus });
  opening = null;
  settleEveryMachineConnection();
  markStatusDirty(sessionId);
}

export function cancelMachineOpening(): void {
  if (!opening) return;
  const { machineId, sessionId, timer } = opening;
  if (timer !== null) clearTimeout(timer);
  opening = null;
  settleMachineConnection(machineId);
  markStatusDirty(sessionId);
}

function forgetMachineSession(): void {
  cancelMachineOpening();
  lastViewed = null;
}

export function openMachineSession(target: MachineSession, { takesFocus } = { takesFocus: true }): void {
  const { machineId, sessionId } = target;
  if (connectedMachineOf(machineId) === undefined) return;
  cancelMachineOpening();
  clearHeaderError(OPEN_ERROR_SOURCE);
  if (sessionServers.isHeldByAnother(machineId, sessionId)) {
    reportHeaderError({ source: OPEN_ERROR_SOURCE, message: 'Another machine already has a session with this id, so this one stays closed.' });
    return;
  }
  lastViewed = { machineId, sessionId };
  const openingSession: OpeningSession = { machineId, sessionId, takesFocus, timer: setTimeout(() => failOpening(openingSession), OPEN_DEADLINE_MS) };
  opening = openingSession;
  if (connectMachine(machineId) === null) { cancelMachineOpening(); return; }
  settleMachineConnection(machineId);
  markStatusDirty(sessionId);
  finishOpening();
}

async function wakeThenOpen(target: MachineSession): Promise<void> {
  cancelMachineOpening();
  clearHeaderError(OPEN_ERROR_SOURCE);
  const wakingSession: OpeningSession = { ...target, takesFocus: true, timer: null };
  opening = wakingSession;
  markStatusDirty(target.sessionId);
  const machineName = linkedMachines().find(({ machine }) => machine.id === target.machineId)?.machine.name ?? 'Its machine';
  const problem = await wakeMachine(target.machineId);
  if (opening !== wakingSession) return;
  if (problem === null) {
    openMachineSession(target);
    return;
  }
  cancelMachineOpening();
  reportHeaderError({ source: OPEN_ERROR_SOURCE, message: `${machineName} did not wake: ${problem}. The session was not opened.` });
}

export function openMachineRow(rowId: string): boolean {
  const target = machineSessionOfRow(rowId);
  if (target) {
    openMachineSession(target);
    return true;
  }
  const targetOfStoppedMachine = machineSessionOfRow(rowId, ({ canWake, canOpenFrame }) => canWake && canOpenFrame !== false);
  if (targetOfStoppedMachine === null) return false;
  wakeThenOpen(targetOfStoppedMachine).catch((error: unknown) => { console.warn('[machines] a session of a stopped machine did not open', error); });
  return true;
}

function failStep(stepKey: string, { machineId, errorSource, overdueText }: AwaitedStep): void {
  awaitedSteps.delete(stepKey);
  settleMachineConnection(machineId);
  const machineName = connectedMachineOf(machineId)?.machine.name ?? 'Its machine';
  reportHeaderError({ source: errorSource, message: `${machineName} did not answer in time, so ${overdueText}` });
}

function finishAwaitedSteps(): void {
  for (const [stepKey, step] of [...awaitedSteps]) {
    if (!isReady(step)) continue;
    clearTimeout(step.timer);
    awaitedSteps.delete(stepKey);
    step.run();
    settleMachineConnection(step.machineId);
  }
}

function runOnceReady(step: MachineStep): void {
  const { machineId, sessionId, errorSource, heldText } = step;
  if (connectedMachineOf(machineId) === undefined) return;
  const stepKey = `${errorSource} ${rowIdOf(step)}`;
  if (awaitedSteps.has(stepKey)) return;
  if (sessionServers.isHeldByAnother(machineId, sessionId)) {
    reportHeaderError({ source: errorSource, message: `Another machine already has a session with this id, so ${heldText}` });
    return;
  }
  clearHeaderError(errorSource);
  const awaitedStep: AwaitedStep = { ...step, timer: setTimeout(() => failStep(stepKey, awaitedStep), OPEN_DEADLINE_MS) };
  awaitedSteps.set(stepKey, awaitedStep);
  if (connectMachine(machineId) === null) {
    clearTimeout(awaitedStep.timer);
    awaitedSteps.delete(stepKey);
    return;
  }
  settleMachineConnection(machineId);
  finishAwaitedSteps();
}

export function removeRow(rowId: string): void {
  const target = machineSessionOfRow(rowId);
  if (target === null) {
    if (machineSessionOfRow(rowId, () => true) !== null) return;
    requestSessionRemoval(rowId);
    return;
  }
  runOnceReady({
    ...target,
    errorSource: REMOVE_ERROR_SOURCE,
    heldText: 'this one was not removed.',
    overdueText: 'the session was not removed. Press Remove on its row to try again.',
    run: () => { requestSessionRemoval(target.sessionId); },
  });
}

export function startBesideMachineSession({ machineId, sessionId }: MachineSession, label: string): void {
  runOnceReady({
    machineId,
    sessionId,
    errorSource: ADD_SESSION_ERROR_SOURCE,
    heldText: 'no session was started.',
    overdueText: 'no session was started. Press the add button to try again.',
    run: () => { quickAddSession(sessionUIs.get(sessionId)?.path, label, machineId); },
  });
}

export function canOpenMachineRow(rowId: string): boolean {
  return machineSessionOfRow(rowId) !== null;
}

export function reopenMachineSession(): boolean {
  if (opening) return true;
  if (!lastViewed || machineSessionOfRow(rowIdOf(lastViewed)) === null) return false;
  openMachineSession(lastViewed);
  return true;
}

export function noteSessionViewed(sessionId: string): void {
  clearHeaderError(OPEN_ERROR_SOURCE);
  const server = sessionServers.serverOf(sessionId);
  lastViewed = server === HOME_SERVER ? null : { machineId: server, sessionId };
  if (opening?.sessionId !== sessionId) cancelMachineOpening();
}

export function isOpeningMachineSession(): boolean {
  return opening !== null;
}

export function openingRowId(): string | null {
  return opening && rowIdOf(opening);
}

export function lastViewedMachineRowId(): string | null {
  return lastViewed && rowIdOf(lastViewed);
}

export function holdMachine(machineId: string): () => void {
  const hold = { machineId };
  machineHolds.add(hold);
  return () => {
    if (machineHolds.delete(hold)) settleMachineConnection(machineId);
  };
}

function isMachineInUse(machineId: string): boolean {
  const heldMachineIds = [...awaitedSteps.values(), ...machineHolds].map((hold) => hold.machineId);
  if (opening?.machineId === machineId || heldMachineIds.includes(machineId)) return true;
  const { focusedSessionId, phoneScreen } = uiState.snapshot();
  const phoneSessionId = phoneScreen === PHONE_DISPLAY_SCREEN ? getPhoneSessionId() : getVisiblePhoneSessionId();
  const sessionIdsInUse = [focusedSessionId, phoneSessionId, shownTraceSessionId(), ...sessionsUnderRemoval(), ...sessionsUploading()];
  return sessionIdsInUse.some((sessionId) => sessionId !== null && sessionServers.serverOf(sessionId) === machineId);
}

export function wireMachineSessions(show: SessionView): void {
  showInSessionView = show;
  startMachineConnections(isMachineInUse);
  onSessionCardsChanged(() => {
    if (opening) queueMicrotask(finishOpening);
    if (awaitedSteps.size > 0) queueMicrotask(finishAwaitedSteps);
  });
  uiState.subscribe(() => { setTimeout(settleEveryMachineConnection); });
  subscribeTrace(settleEveryMachineConnection);
  onRemovalsChanged(settleEveryMachineConnection);
  onUploadEnded(settleEveryMachineConnection);
}
