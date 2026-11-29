import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticSessionSnooze } from '../sessions-core.ts';

interface SnoozeSessionInput {
  id: string;
}

const snoozeSessionAction = defineAction<SnoozeSessionInput>({
  type: 'snooze-session',
  payload: ({ id }) => ({ id }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticSessionSnooze(draft, id);
    });
  },
  noticeSource: 'Snooze',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default snoozeSessionAction;
