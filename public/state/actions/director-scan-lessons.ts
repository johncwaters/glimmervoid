import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';

export interface DirectorScanLessonsActionInput {
  sessionIds?: string[];
}

const directorScanLessonsAction = defineAction<DirectorScanLessonsActionInput>({
  type: 'director-scan-lessons',
  carryWindowMs: 0,
  payload: ({ sessionIds }) => (sessionIds ? { sessionIds } : {}),
  isReplyOk: (reply) => reply.type === 'director-action-result' && reply.ok,
  noticeSource: 'Director',
  rollbackNotice: (error) => `Could not scan recent traces: ${errorMessage(error)}`,
});

export default directorScanLessonsAction;
