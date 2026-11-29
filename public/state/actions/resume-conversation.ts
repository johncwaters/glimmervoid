import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface ResumeConversationInput {
  id: string;
  conversationId: string;
}

export function resumeConversationFailureText(errorText: string, refusedReply: ServerMessage | null): string {
  if (!refusedReply) return errorText;
  if (refusedReply.type === 'error') return refusedReply.message;
  if (refusedReply.type === 'resume-conversation-ack' && refusedReply.error) return refusedReply.error;
  return 'The conversation was not changed.';
}

const resumeConversationAction = defineAction<ResumeConversationInput>({
  type: 'resume-conversation',
  payload: ({ id, conversationId }) => ({ id, conversationId }),
  optimistic: ({ id, conversationId }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('resume-conversation', id, conversationId));
    });
  },
  isReplyOk: (reply) => reply.type === 'resume-conversation-ack' && reply.ok,
  noticeSource: 'Restart',
  noticeSessionId: ({ id }) => id,
  rollbackNotice: (error, _input, failure) => resumeConversationFailureText(errorMessage(error), failure.refusedReply),
});

export default resumeConversationAction;
