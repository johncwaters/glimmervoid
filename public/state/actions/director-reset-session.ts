import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';

export interface DirectorResetSessionActionInput {
  sessionId: string;
}

const directorResetSessionAction = defineAction<DirectorResetSessionActionInput>({
  type: 'director-reset-session',
  carryWindowMs: 0,
  payload: ({ sessionId }) => ({ sessionId }),
  isReplyOk: (reply) => reply.type === 'director-action-result' && reply.ok,
  noticeSource: 'Director',
  rollbackNotice: (error) => `Could not reset Director session state: ${errorMessage(error)}`,
});

export default directorResetSessionAction;
