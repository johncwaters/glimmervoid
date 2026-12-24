import { notifyMessageOf } from '../../notifications/core/notify-copy-core.ts';
import type { NotifyMessageCategory } from '../../notifications/core/notify-copy-core.ts';
import type { NotificationManager } from '../../notifications/notification-manager.ts';
import type { MachineEntry, MachineFeedFrame, MachineView, SessionSummary } from '../../shared/contracts/machines.ts';
import { NOTIFICATION_STATES } from '../../shared/notification-states.ts';
import { remoteRowIdOf, remoteRowOf } from '../../shared/session-link.ts';
import { alertedNameOf, attentionOfRow, decideRowAlert } from './core/machine-alert-core.ts';
import type { RowAttention } from './core/machine-alert-core.ts';

type AlertLifecycle = Pick<NotificationManager, 'acknowledge' | 'getNotificationState' | 'savedAlertIds' | 'trigger'>;

interface MachineAlertsOptions {
  notifications: () => AlertLifecycle;
  isHomeSession: (sessionId: string) => boolean;
}

interface WaitingAlert {
  category: NotifyMessageCategory;
  sessionName: string;
}

interface KnownMachine {
  isConnected: boolean;
  attentionBySessionId: Map<string, RowAttention>;
  waitingAlertBySessionId: Map<string, WaitingAlert>;
}

function sessionIdsOnMachine(machineId: string, alertIds: readonly string[]): string[] {
  return alertIds.flatMap((alertId) => {
    const remote = remoteRowOf(alertId);
    return remote?.machineId === machineId ? [remote.sessionId] : [];
  });
}

function createMachineAlerts({ notifications, isHomeSession }: MachineAlertsOptions) {
  const knownMachineById = new Map<string, KnownMachine>();

  function knownMachineOf(machineId: string): KnownMachine {
    const known = knownMachineById.get(machineId) ?? { isConnected: false, attentionBySessionId: new Map(), waitingAlertBySessionId: new Map() };
    knownMachineById.set(machineId, known);
    return known;
  }

  function clearAlert(machineId: string, sessionId: string): void {
    knownMachineOf(machineId).waitingAlertBySessionId.delete(sessionId);
    notifications().acknowledge(remoteRowIdOf(machineId, sessionId));
  }

  function forgetRow(machineId: string, sessionId: string): void {
    knownMachineOf(machineId).attentionBySessionId.delete(sessionId);
    clearAlert(machineId, sessionId);
  }

  function noteRow(machineId: string, row: SessionSummary, { isSilent }: { isSilent: boolean }): void {
    const { attentionBySessionId, waitingAlertBySessionId } = knownMachineOf(machineId);
    const attention = attentionOfRow(row);
    const isAlertStanding = waitingAlertBySessionId.has(row.id) || notifications().getNotificationState(remoteRowIdOf(machineId, row.id)) !== NOTIFICATION_STATES.IDLE;
    const { shouldAcknowledge, category } = decideRowAlert(attentionBySessionId.get(row.id), attention, isAlertStanding);
    attentionBySessionId.set(row.id, attention);
    const isSavedPhoneAlertKept = isSilent && category !== null && !isAlertStanding;
    if (shouldAcknowledge && !isSavedPhoneAlertKept) clearAlert(machineId, row.id);
    if (category !== null && !isSilent) waitingAlertBySessionId.set(row.id, { category, sessionName: row.name });
  }

  function forgetUnlistedRows(machineId: string, { sessions, isPartial }: Extract<MachineFeedFrame, { type: 'summary' }>): void {
    const listedIds = new Set(sessions.map(({ id }) => id));
    const savedIds = isPartial ? [] : sessionIdsOnMachine(machineId, notifications().savedAlertIds());
    for (const sessionId of new Set([...knownMachineOf(machineId).attentionBySessionId.keys(), ...savedIds])) {
      if (!listedIds.has(sessionId)) forgetRow(machineId, sessionId);
    }
  }

  return {
    noteFrame: ({ entry, state }: MachineView, frame: MachineFeedFrame | null): void => {
      const known = knownMachineOf(entry.id);
      const isSilent = !known.isConnected;
      known.isConnected = state === 'connected';
      if (!known.isConnected || frame === null) return;
      for (const row of frame.type === 'summary' ? frame.sessions : frame.changed) noteRow(entry.id, row, { isSilent });
      if (frame.type === 'summary') {
        forgetUnlistedRows(entry.id, frame);
        return;
      }
      for (const sessionId of frame.removedIds) forgetRow(entry.id, sessionId);
    },
    raiseWaiting: (machine: MachineEntry, isOwnRow: (sessionId: string) => boolean): boolean => {
      const { waitingAlertBySessionId } = knownMachineOf(machine.id);
      const raisable = [...waitingAlertBySessionId].filter(([sessionId]) => isOwnRow(sessionId) && !isHomeSession(sessionId));
      waitingAlertBySessionId.clear();
      for (const [sessionId, { category, sessionName }] of raisable) {
        notifications().trigger(remoteRowIdOf(machine.id, sessionId), category, notifyMessageOf(category, alertedNameOf(machine.name, sessionName)));
      }
      return raisable.length > 0;
    },
    forgetMachine: (machineId: string): void => {
      for (const sessionId of [...knownMachineOf(machineId).attentionBySessionId.keys()]) forgetRow(machineId, sessionId);
      knownMachineById.delete(machineId);
    },
  };
}

type MachineAlerts = ReturnType<typeof createMachineAlerts>;

export { createMachineAlerts };
export type { AlertLifecycle, MachineAlerts };
