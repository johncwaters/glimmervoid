import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { addSessionRefusalText } from '../../session-actions-core.ts';
import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface QuickSessionInput {
  id: string;
}

export function quickSessionFailureText(errorText: string, refusedReply: ServerMessage | null): string {
  if (refusedReply) return addSessionRefusalText(refusedReply);
  return `The session was not added: ${errorText} Add it again once the server answers.`;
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
  rollbackNotice: (error, _input, failure) => quickSessionFailureText(errorMessage(error), failure.refusedReply),
});

export default quickSessionAction;
