import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticSessionRestart } from '../sessions-core.ts';

interface ForceRestartInput {
  id: string;
  fresh?: boolean;
  conversationId?: string;
}

const forceRestartAction = defineAction<ForceRestartInput>({
  type: 'force-restart',
  payload: ({ id, fresh, conversationId }) => ({
    id,
    ...(fresh !== undefined ? { fresh } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
  }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticSessionRestart(draft, id);
    });
  },
  noticeSource: 'Restart session',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default forceRestartAction;
