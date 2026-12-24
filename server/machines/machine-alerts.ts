import { notifyMessageOf } from '../../notifications/core/notify-copy-core.ts';
import type { NotificationManager } from '../../notifications/notification-manager.ts';
import type { MachineEntry, MachineFeedFrame, MachineView, SessionAlertCategory, SessionSummary } from '../../shared/contracts/machines.ts';
import { remoteRowIdOf, remoteRowOf } from '../../shared/session-link.ts';
import { alertedNameOf, unlinkedText } from './core/machine-alert-core.ts';
import { linkedMachineStateOf } from './core/machine-link-core.ts';

type AlertLifecycle = Pick<NotificationManager, 'acknowledge' | 'recheckPhoneAlerts' | 'savedAlertIds' | 'trigger'>;

const AGENTS_HOLD_AFTER_LINK_LOSS_MS = 60_000;

interface MachineAlertsOptions {
  notifications: () => AlertLifecycle;
  isHomeSession: (sessionId: string) => boolean;
  nowMs?: () => number;
}

interface MachineDecisionsOptions {
  acknowledge: (sessionId: string) => void;
  savedSessionIds: () => string[];
}

interface WaitingAlert {
  category: SessionAlertCategory;
  sessionName: string;
  agentNote: string | null;
}

function latestSequenceOf(rows: readonly SessionSummary[]): number {
  return rows.reduce((latest, { alert }) => Math.max(latest, alert?.sequence ?? 0), 0);
}

function createAgentsHold(nowMs: () => number) {
  const busySessionIds = new Set<string>();
  let endsAtMs = Infinity;

  return {
    noteConnected: (): void => { endsAtMs = Infinity; },
    noteNotConnected: (view: MachineView): void => {
      const graceEndsAtMs = linkedMachineStateOf(view) === 'reconnecting' ? nowMs() + AGENTS_HOLD_AFTER_LINK_LOSS_MS : 0;
      endsAtMs = Math.min(endsAtMs, graceEndsAtMs);
    },
    noteRow: ({ id, hasActiveAgents }: Pick<SessionSummary, 'id' | 'hasActiveAgents'>): void => {
      if (hasActiveAgents) {
        busySessionIds.add(id);
        return;
      }
      busySessionIds.delete(id);
    },
    keepOnly: (listedIds: ReadonlySet<string>): void => {
      for (const sessionId of busySessionIds) if (!listedIds.has(sessionId)) busySessionIds.delete(sessionId);
    },
    isHeld: (sessionId: string): boolean => busySessionIds.has(sessionId) && nowMs() < endsAtMs,
  };
}

function createMachineDecisions({ acknowledge, savedSessionIds }: MachineDecisionsOptions) {
  const alertedSessionIds = new Set<string>();
  const waitingAlertBySessionId = new Map<string, WaitingAlert>();
  let latestSequence = 0;

  function clearAlert(sessionId: string): void {
    alertedSessionIds.delete(sessionId);
    waitingAlertBySessionId.delete(sessionId);
    acknowledge(sessionId);
  }

  function noteRow({ id, name, alert }: SessionSummary, sequenceBefore: number): void {
    const isNewDecision = alert !== null && alert.sequence > sequenceBefore;
    if (alert === null || isNewDecision) clearAlert(id);
    if (alert === null) return;
    alertedSessionIds.add(id);
    if (isNewDecision) waitingAlertBySessionId.set(id, { category: alert.category, sessionName: name, agentNote: alert.agentNote });
  }

  return {
    startSilentlyFrom: (sequence: number): void => { latestSequence = sequence; },
    noteRows: (rows: readonly SessionSummary[]): void => {
      const sequenceBefore = latestSequence;
      latestSequence = Math.max(sequenceBefore, latestSequenceOf(rows));
      for (const row of rows) noteRow(row, sequenceBefore);
    },
    clearAlert,
    clearUnlisted: (listedIds: ReadonlySet<string>, isPartial: boolean): void => {
      for (const sessionId of new Set([...alertedSessionIds, ...(isPartial ? [] : savedSessionIds())])) {
        if (!listedIds.has(sessionId)) clearAlert(sessionId);
      }
    },
    takeWaiting: (): [sessionId: string, alert: WaitingAlert][] => {
      const waitingAlerts = [...waitingAlertBySessionId];
      waitingAlertBySessionId.clear();
      return waitingAlerts;
    },
  };
}

function createKnownMachine(options: MachineDecisionsOptions, nowMs: () => number) {
  const agentsHold = createAgentsHold(nowMs);
  const decisions = createMachineDecisions(options);
  let isConnected = false;

  function noteSummary({ sessions, isPartial, latestAlertSequence }: Extract<MachineFeedFrame, { type: 'summary' }>, isFirstFrame: boolean): void {
    if (isFirstFrame) decisions.startSilentlyFrom(Math.max(latestAlertSequence, latestSequenceOf(sessions)));
    const listedIds = new Set(sessions.map(({ id }) => id));
    decisions.noteRows(sessions);
    decisions.clearUnlisted(listedIds, isPartial);
    for (const row of sessions) agentsHold.noteRow(row);
    agentsHold.keepOnly(listedIds);
  }

  return {
    hasActiveAgents: agentsHold.isHeld,
    takeWaiting: decisions.takeWaiting,
    clearEveryAlert: (): void => decisions.clearUnlisted(new Set(), false),
    noteNotConnected: (view: MachineView): void => {
      isConnected = false;
      agentsHold.noteNotConnected(view);
    },
    noteConnected: (frame: MachineFeedFrame | null): void => {
      const isFirstFrame = !isConnected;
      isConnected = true;
      agentsHold.noteConnected();
      if (frame === null) return;
      if (frame.type === 'summary') {
        noteSummary(frame, isFirstFrame);
        return;
      }
      decisions.noteRows(frame.changed);
      for (const row of frame.changed) agentsHold.noteRow(row);
      for (const id of frame.removedIds) {
        agentsHold.noteRow({ id, hasActiveAgents: false });
        decisions.clearAlert(id);
      }
    },
  };
}

function createMachineAlerts({ notifications, isHomeSession, nowMs = () => performance.now() }: MachineAlertsOptions) {
  const knownMachineById = new Map<string, ReturnType<typeof createKnownMachine>>();

  function knownMachineOf(machineId: string): ReturnType<typeof createKnownMachine> {
    const known = knownMachineById.get(machineId) ?? createKnownMachine({
      acknowledge: (sessionId) => { notifications().acknowledge(remoteRowIdOf(machineId, sessionId)); },
      savedSessionIds: () => notifications().savedAlertIds().flatMap((alertId) => {
        const remote = remoteRowOf(alertId);
        return remote?.machineId === machineId ? [remote.sessionId] : [];
      }),
    }, nowMs);
    knownMachineById.set(machineId, known);
    return known;
  }

  return {
    noteFrame: (view: MachineView, frame: MachineFeedFrame | null): void => {
      const known = knownMachineOf(view.entry.id);
      if (view.state === 'connected') {
        known.noteConnected(frame);
        return;
      }
      known.noteNotConnected(view);
      notifications().recheckPhoneAlerts();
    },
    raiseWaiting: (machine: MachineEntry, isOwnRow: (sessionId: string) => boolean): boolean => {
      const raisable = knownMachineOf(machine.id).takeWaiting().filter(([sessionId]) => isOwnRow(sessionId) && !isHomeSession(sessionId));
      for (const [sessionId, { category, sessionName, agentNote }] of raisable) {
        notifications().trigger(remoteRowIdOf(machine.id, sessionId), category, notifyMessageOf(category, alertedNameOf(machine.name, sessionName), unlinkedText(agentNote ?? '')));
      }
      return raisable.length > 0;
    },
    recheckHeldAlerts: (): void => notifications().recheckPhoneAlerts(),
    hasActiveAgents: (alertId: string): boolean => {
      const remote = remoteRowOf(alertId);
      return remote !== null && (knownMachineById.get(remote.machineId)?.hasActiveAgents(remote.sessionId) ?? false);
    },
    forgetMachine: (machineId: string): void => {
      knownMachineOf(machineId).clearEveryAlert();
      knownMachineById.delete(machineId);
    },
  };
}

type MachineAlerts = ReturnType<typeof createMachineAlerts>;

export { createMachineAlerts };
export type { AlertLifecycle, MachineAlerts };
