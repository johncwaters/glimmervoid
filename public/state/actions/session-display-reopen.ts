import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';

interface SessionDisplayReopenInput {
  sessionId: string;
}

const sessionDisplayReopenAction = defineAction<SessionDisplayReopenInput>({
  type: 'session-display-reopen',
  payload: ({ sessionId }) => ({ id: sessionId }),
  isReplyOk: (reply) => reply.type === 'session-display-reopen-result' && reply.ok,
  noticeSource: 'Display',
  noticeSessionId: ({ sessionId }) => sessionId,
  rollbackNotice: (error) => `Could not open the display. ${errorMessage(error)}`,
});

export default sessionDisplayReopenAction;
