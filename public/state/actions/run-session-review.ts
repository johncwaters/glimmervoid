import type { SessionReviewAgent } from '#shared/contracts/session-review.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface RunSessionReviewInput {
  id: string;
  agent?: SessionReviewAgent;
}

const runSessionReviewAction = defineAction<RunSessionReviewInput>({
  type: 'run-session-review',
  payload: ({ id, agent }) => (agent ? { id, agent } : { id }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('run-session-review', id));
    });
  },
  noticeSource: 'Review',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default runSessionReviewAction;
