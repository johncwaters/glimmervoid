import { SessionAlertCategory } from '../../shared/contracts/machines.ts';
import type { SessionAlert } from '../../shared/contracts/machines.ts';

interface NotificationChange {
  session: string;
  event: string;
  category: string | null;
}

interface SessionAlertsOptions {
  isListedSession: (sessionId: string) => boolean;
  onChanged: (sessionId: string) => void;
}

function createSessionAlerts({ isListedSession, onChanged }: SessionAlertsOptions) {
  const standingAlertBySessionId = new Map<string, SessionAlert>();
  let latestSequence = 0;

  function noteTriggered(sessionId: string, notifiedCategory: string | null): void {
    const category = SessionAlertCategory.safeParse(notifiedCategory);
    if (!category.success || !isListedSession(sessionId)) return;
    latestSequence += 1;
    standingAlertBySessionId.set(sessionId, { category: category.data, sequence: latestSequence });
    onChanged(sessionId);
  }

  return {
    alertOf: (sessionId: string): SessionAlert | null => standingAlertBySessionId.get(sessionId) ?? null,
    noteNotificationChange: ({ session: sessionId, event, category }: NotificationChange): void => {
      if (event === 'trigger') noteTriggered(sessionId, category);
      if (event === 'acknowledge' && standingAlertBySessionId.delete(sessionId)) onChanged(sessionId);
    },
  };
}

export { createSessionAlerts };
