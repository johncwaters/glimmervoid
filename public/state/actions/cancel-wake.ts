import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface CancelWakeInput {
  id: string;
  wake: string;
}

const cancelWakeAction = defineAction<CancelWakeInput>({
  type: 'cancel-wake',
  payload: ({ id, wake }) => ({ id, wake }),
  optimistic: ({ id, wake }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('cancel-wake', id, wake));
    });
  },
  noticeSource: 'Wake',
  noticeSessionId: ({ id }) => id,
  rollbackNotice: (error) => errorMessage(error),
});

export default cancelWakeAction;
