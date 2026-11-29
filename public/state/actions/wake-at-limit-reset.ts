import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface WakeAtLimitResetInput {
  id: string;
  describeFailure: (failure: ActionFailure) => string;
}

const wakeAtLimitResetAction = defineAction<WakeAtLimitResetInput>({
  type: 'wake-at-limit-reset',
  payload: ({ id }) => ({ id }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('wake-at-limit-reset', id));
    });
  },
  isReplyOk: (reply) => reply.type === 'wake-at-limit-reset-result' && reply.ok,
  noticeSource: 'Wake',
  noticeSessionId: ({ id }) => id,
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default wakeAtLimitResetAction;
