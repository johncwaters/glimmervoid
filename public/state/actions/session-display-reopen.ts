import type { DisplayViewMove } from '#shared/contracts/session-displays.ts';
import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';

interface SessionDisplayReopenInput {
  sessionId: string;
  view: DisplayViewMove;
}

const sessionDisplayReopenAction = defineAction<SessionDisplayReopenInput>({
  type: 'session-display-reopen',
  payload: ({ sessionId, view }) => ({ id: sessionId, view }),
  isReplyOk: (reply) => reply.type === 'session-display-reopen-result' && reply.ok,
  noticeSource: 'Display',
  noticeSessionId: ({ sessionId }) => sessionId,
  rollbackNotice: (error) => `Could not open the display. ${errorMessage(error)}`,
});

export default sessionDisplayReopenAction;
