import type { TerminalPromptAnswer } from '#shared/contracts/terminal-prompt.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPromptAnswer } from '../sessions-core.ts';

interface AnswerTerminalPromptInput {
  id: string;
  promptId: string;
  answer: TerminalPromptAnswer;
}

const answerTerminalPromptAction = defineAction<AnswerTerminalPromptInput>({
  type: 'answer-terminal-prompt',
  carryWindowMs: 0,
  optimistic: ({ id, promptId }, apply) => {
    apply(sessionsCollection, (draft) => applyOptimisticPromptAnswer(draft, id, promptId));
  },
  isReplyOk: (reply) => reply.type === 'session-action-result' && reply.ok,
  noticeSource: 'Gestures',
  rollbackNotice: (error) => `The answer was not sent: ${error instanceof Error ? error.message : String(error)}`,
});

export default answerTerminalPromptAction;
