import { notifyMessageOf } from '../../notifications/core/notify-copy-core.ts';
import type { Session } from '../../session/sessions.ts';
import { clock } from '../../shared/clock.ts';
import { createCoalescedTimer, type CoalescedTimer } from '../../shared/coalesce-timer.ts';
import type { SessionStatusFields } from '../../shared/contracts/control-messages.ts';
import type { SessionAlertCategory } from '../../shared/contracts/machines.ts';
import type { TerminalPrompt } from '../../shared/contracts/terminal-prompt.ts';
import { ESCALATION_INTERVAL_MS } from '../../shared/notification-states.ts';
import { STATES, type SessionState } from '../../shared/states.ts';

interface Notifications {
  trigger(id: string, category: string, message: string, agentNote?: string | null, delivery?: 'normal' | 'reminder'): void;
}

export function wireQuestionReminders(
  session: Session,
  notifications: Notifications,
  noteStatus: (fields: SessionStatusFields) => void,
  flushStatus: () => void,
) {
  let reminder: CoalescedTimer | undefined;
  function syncQuestionReminder(): void {
    reminder?.cancel();
    if (session.attentionOwner !== 'operator' || session.state !== STATES.WAITING) return;
    const prompt = session.terminalPrompt.current();
    if (prompt?.kind !== 'question') return;
    const delayMs = session.stateSince + ESCALATION_INTERVAL_MS - clock.nowMs();
    if (delayMs <= 0) return;
    reminder = createCoalescedTimer({
      mode: 'leading',
      delayMs,
      run: () => {
        if (session._destroyed || session.state !== STATES.WAITING || session.terminalPrompt.current()?.promptId !== prompt.promptId) return;
        notifications.trigger(session.id, 'waiting', `${session.name}: A question is waiting in Display`, null, 'reminder');
      },
    });
    reminder.schedule();
  }

  function noteTransition(from: SessionState, to: SessionState, event: string): void {
    syncQuestionReminder();
    noteStatus({
      transition: { from, to, event },
      stateSince: session.stateSince,
      workElapsedMs: session.workElapsedMs,
      workSince: session.workSince,
      skipPerms: session.dangerouslySkipPermissions,
      saneYolo: session.saneYolo,
      ...(session.failureReason === null ? {} : { failureReason: session.failureReason }),
      snoozeCause: session.snoozeCause,
    });
  }

  session.on('terminal-prompt-change', ({ terminalPrompt }: { terminalPrompt: TerminalPrompt | null }) => {
    noteStatus({ terminalPrompt });
    syncQuestionReminder();
  });

  const notify = (category: SessionAlertCategory, agentNote: string | null) => {
    if (category === 'waiting' && session.terminalPrompt.current()?.kind === 'question') flushStatus();
    notifications.trigger(session.id, category, notifyMessageOf(category, session.name, agentNote), agentNote);
  };
  return { notify, noteTransition, cancelReminder: () => reminder?.cancel() };
}
