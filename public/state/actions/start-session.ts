import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticSessionStart } from '../sessions-core.ts';

interface StartSessionInput {
  id: string;
}

const startSessionAction = defineAction<StartSessionInput>({
  type: 'start-session',
  payload: ({ id }) => ({ id }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticSessionStart(draft, id);
    });
  },
  noticeSource: 'Start session',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default startSessionAction;
