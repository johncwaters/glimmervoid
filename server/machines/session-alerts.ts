import { MACHINE_ROW_LIMITS, SessionAlertCategory } from '../../shared/contracts/machines.ts';
import type { SessionAlert } from '../../shared/contracts/machines.ts';
import { clippedLine } from './core/session-summary-core.ts';

interface NotificationChange {
  session: string;
  event: string;
  category: string | null;
  agentNote: string | null;
}

interface SessionAlertsOptions {
  isListedSession: (sessionId: string) => boolean;
  onChanged: (sessionId: string) => void;
}

function createSessionAlerts({ isListedSession, onChanged }: SessionAlertsOptions) {
  const standingAlertBySessionId = new Map<string, SessionAlert>();
  let latestSequence = 0;

  function noteTriggered(sessionId: string, notifiedCategory: string | null, agentNote: string | null): void {
    const category = SessionAlertCategory.safeParse(notifiedCategory);
    if (!category.success || !isListedSession(sessionId)) return;
    latestSequence += 1;
    standingAlertBySessionId.set(sessionId, { category: category.data, sequence: latestSequence, agentNote: agentNote === null ? null : clippedLine(agentNote, MACHINE_ROW_LIMITS.alertNoteChars) });
    onChanged(sessionId);
  }

  return {
    alertOf: (sessionId: string): SessionAlert | null => standingAlertBySessionId.get(sessionId) ?? null,
    noteNotificationChange: ({ session: sessionId, event, category, agentNote }: NotificationChange): void => {
      if (event === 'trigger') noteTriggered(sessionId, category, agentNote);
      if (event === 'acknowledge' && standingAlertBySessionId.delete(sessionId)) onChanged(sessionId);
    },
  };
}

export { createSessionAlerts };
