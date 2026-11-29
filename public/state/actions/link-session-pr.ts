import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface LinkSessionPrInput {
  id: string;
  key: string;
}

const linkSessionPrAction = defineAction<LinkSessionPrInput>({
  type: 'link-session-pr',
  payload: ({ id, key }) => ({ id, key }),
  optimistic: ({ id, key }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('link-session-pr', id, key));
    });
  },
  noticeSource: 'Link pull request',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default linkSessionPrAction;
