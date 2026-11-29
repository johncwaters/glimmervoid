import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticTaskTitle } from '../sessions-core.ts';

interface SetSessionTitleInput {
  id: string;
  title: string;
}

const setSessionTitleAction = defineAction<SetSessionTitleInput>({
  type: 'set-session-title',
  payload: ({ id, title }) => ({ id, title }),
  optimistic: ({ id, title }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticTaskTitle(draft, id, title);
    });
  },
  noticeSource: 'Task',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default setSessionTitleAction;
