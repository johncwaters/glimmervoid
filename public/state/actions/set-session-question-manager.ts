import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticQuestionManager } from '../sessions-core.ts';

interface SetSessionQuestionManagerInput {
  id: string;
  isOn: boolean;
}

const setSessionQuestionManagerAction = defineAction<SetSessionQuestionManagerInput>({
  type: 'set-session-question-manager',
  payload: ({ id, isOn }) => ({ id, isOn }),
  optimistic: ({ id, isOn }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticQuestionManager(draft, id, isOn);
    });
  },
  noticeSource: 'Question manager',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default setSessionQuestionManagerAction;
