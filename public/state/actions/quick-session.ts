import { addSessionAgainFailureText } from '../../session-actions-core.ts';
import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface QuickSessionInput {
  id: string;
}

const quickSessionAction = defineAction<QuickSessionInput>({
  type: 'quick-session',
  payload: ({ id }) => ({ id }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('quick-session', id));
    });
  },
  isReplyOk: (reply) => reply.type === 'add-session-result' && reply.ok,
  noticeSource: 'Add session',
  noticeSessionId: ({ id }) => id,
  rollbackNotice: (error, _input, failure) => addSessionAgainFailureText(errorMessage(error), failure.refusedReply),
});

export default quickSessionAction;
