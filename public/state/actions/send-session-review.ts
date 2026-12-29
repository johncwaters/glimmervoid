import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';
import { errorMessage } from '#shared/text.ts';

interface SendSessionReviewInput {
  id: string;
  startedAt: number;
}

const sendSessionReviewAction = defineAction<SendSessionReviewInput>({
  type: 'send-session-review',
  payload: ({ id, startedAt }) => ({ id, startedAt }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('send-session-review', id));
    });
  },
  noticeSource: 'Review',
  rollbackNotice: errorMessage,
});

export default sendSessionReviewAction;
