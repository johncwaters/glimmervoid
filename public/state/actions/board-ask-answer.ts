import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import studioCollection from '../collections/studio.ts';

const ANSWER_TIMEOUT_MS = 10000;

interface BoardAskAnswerInput {
  boardId: string;
  askBoxId: string;
  answer: string;
  describeFailure: (failure: ActionFailure) => string;
}

export function askAnswerKey(boardId: string, askBoxId: string): string {
  return `${boardId}:${askBoxId}`;
}

const boardAskAnswerAction = defineAction<BoardAskAnswerInput>({
  type: 'board-ask-answer',
  timeoutMs: ANSWER_TIMEOUT_MS,
  payload: ({ boardId, askBoxId, answer }) => ({ boardId, askBoxId, answer }),
  optimistic: ({ boardId, askBoxId }, apply) => {
    apply(studioCollection, (draft) => {
      draft.askAnswersInFlight.push(askAnswerKey(boardId, askBoxId));
    });
  },
  isReplyOk: (reply) => reply.type === 'board-ask-answer-result' && reply.ok,
  noticeSource: 'Board question',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default boardAskAnswerAction;
