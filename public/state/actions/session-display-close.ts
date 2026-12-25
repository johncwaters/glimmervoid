import { defineAction } from '../define-action.ts';
import sessionDisplaysCollection, { NO_DISPLAY } from '../collections/session-displays.ts';

interface SessionDisplayCloseInput {
  sessionId: string;
  shownAt: number;
}

const sessionDisplayCloseAction = defineAction<SessionDisplayCloseInput>({
  type: 'session-display-close',
  payload: ({ sessionId, shownAt }) => ({ id: sessionId, shownAt }),
  optimistic: ({ sessionId, shownAt }, apply) => {
    apply(sessionDisplaysCollection, (draft) => {
      draft.stateBySessionId[sessionId] = { ...(draft.stateBySessionId[sessionId] ?? NO_DISPLAY), closedAt: shownAt };
    });
  },
  isReplyOk: (reply) => reply.type === 'session-display-close-result' && reply.ok,
  noticeSource: 'Display',
  noticeSessionId: ({ sessionId }) => sessionId,
  rollbackNotice: 'Could not close the display; it is shown again.',
});

export default sessionDisplayCloseAction;
