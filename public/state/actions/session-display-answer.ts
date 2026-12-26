import type { DisplaySubmission } from '#shared/contracts/display-components.ts';
import { defineAction } from '../define-action.ts';

interface SessionDisplayAnswerInput {
  sessionId: string;
  elementId: string;
  choices?: readonly string[];
  note?: string;
  submission?: DisplaySubmission;
}

const sessionDisplayAnswerAction = defineAction<SessionDisplayAnswerInput>({
  type: 'session-display-answer',
  payload: ({ sessionId, elementId, choices, note, submission }) => ({
    id: sessionId,
    elementId,
    ...(choices ? { choices: [...choices] } : {}),
    ...(note ? { note } : {}),
    ...(submission ? { submission } : {}),
  }),
  isReplyOk: (reply) => reply.type === 'session-display-answer-result' && reply.ok,
  noticeSource: 'Display',
  noticeSessionId: ({ sessionId }) => sessionId,
  rollbackNotice: (_error, _input, failure) => failure.cause || 'Could not deliver the answer to the session.',
});

export default sessionDisplayAnswerAction;
