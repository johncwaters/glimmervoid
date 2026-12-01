import { defineAction } from '../define-action.ts';
import sessionsCollection, { applyChatStopReply } from '../collections/sessions.ts';
import { applyOptimisticChatStop } from '../sessions-core.ts';

interface ChatStopInput {
  id: string;
  entryId?: string;
  askedFrom?: 'chat-page';
}

const chatStopAction = defineAction<ChatStopInput>({
  type: 'chat-stop',
  payload: ({ id, entryId }) => (entryId === undefined ? { id } : { id, entryId }),
  optimistic: ({ id, askedFrom }, apply) => {
    if (askedFrom === 'chat-page') return;
    apply(sessionsCollection, (draft) => {
      applyOptimisticChatStop(draft, id);
    });
  },
  isReplyOk: (reply) => reply.type === 'session-action-result' && reply.ok,
  onReply: (reply, { id, askedFrom }) => {
    if (askedFrom === 'chat-page') return;
    if (reply.type === 'session-action-result' && reply.ok) {
      applyChatStopReply(reply, id);
    }
  },
  noticeSource: 'Chat',
  rollbackNotice: (error, input, failure) => {
    const detail = error instanceof Error ? error.message : String(error);
    if (input.askedFrom === 'chat-page' && failure.refusedReply) return detail;
    return `Could not stop turn: ${detail}`;
  },
});

export default chatStopAction;
