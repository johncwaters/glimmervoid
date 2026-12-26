import { defineAction } from '../define-action.ts';

interface SessionDisplayAnswerInput {
  sessionId: string;
  elementId: string;
  choices: readonly string[];
  note?: string;
}

const sessionDisplayAnswerAction = defineAction<SessionDisplayAnswerInput>({
  type: 'session-display-answer',
  payload: ({ sessionId, elementId, choices, note }) => ({
    id: sessionId,
    elementId,
    choices: [...choices],
    ...(note ? { note } : {}),
  }),
  isReplyOk: (reply) => reply.type === 'session-display-answer-result' && reply.ok,
  noticeSource: 'Display',
  noticeSessionId: ({ sessionId }) => sessionId,
  rollbackNotice: (_error, _input, failure) => failure.cause || 'Could not deliver the answer to the session.',
});

export default sessionDisplayAnswerAction;
