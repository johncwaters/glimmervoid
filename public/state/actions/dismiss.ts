import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticSessionDismiss } from '../sessions-core.ts';

interface DismissInput {
  id: string;
  expectedState?: string;
}

const dismissAction = defineAction<DismissInput>({
  type: 'dismiss',
  payload: ({ id, expectedState }) => ({ id, ...(expectedState !== undefined ? { expectedState } : {}) }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticSessionDismiss(draft, id);
    });
  },
  noticeSource: 'Dismiss',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default dismissAction;
