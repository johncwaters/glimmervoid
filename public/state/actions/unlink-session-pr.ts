import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface UnlinkSessionPrInput {
  id: string;
  key: string;
}

const unlinkSessionPrAction = defineAction<UnlinkSessionPrInput>({
  type: 'unlink-session-pr',
  payload: ({ id, key }) => ({ id, key }),
  optimistic: ({ id, key }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('unlink-session-pr', id, key));
    });
  },
  noticeSource: 'Unlink pull request',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default unlinkSessionPrAction;
