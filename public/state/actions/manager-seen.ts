import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface ManagerSeenInput {
  id: string;
  throughSeq: number;
}

const managerSeenAction = defineAction<ManagerSeenInput>({
  type: 'manager-seen',
  payload: ({ id, throughSeq }) => ({ id, throughSeq }),
  optimistic: ({ id, throughSeq }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('manager-seen', id, String(throughSeq)));
    });
  },
  noticeSource: 'Question manager',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default managerSeenAction;
