import { defineAction } from '../define-action.ts';
import sessionDisplaysCollection from '../collections/session-displays.ts';

interface SessionDisplayCheckInput {
  sessionId: string;
  elementId: string;
  itemId: string;
  label: string;
  isChecked: boolean;
}

const sessionDisplayCheckAction = defineAction<SessionDisplayCheckInput>({
  type: 'session-display-check',
  payload: ({ sessionId, elementId, itemId, label, isChecked }) => ({ id: sessionId, elementId, itemId, label, isChecked }),
  optimistic: ({ sessionId, elementId, itemId, label, isChecked }, apply) => {
    apply(sessionDisplaysCollection, (draft) => {
      const element = draft.stateBySessionId[sessionId]?.display?.elements[elementId];
      if (element?.type !== 'checklist') return;
      const item = element.items.find((candidate) => candidate.id === itemId && candidate.label === label);
      if (item) item.status = isChecked ? 'done' : 'todo';
    });
  },
  isReplyOk: (reply) => reply.type === 'session-display-check-result' && reply.ok,
  noticeSource: 'Display',
  noticeSessionId: ({ sessionId }) => sessionId,
  rollbackNotice: (_error, _input, failure) => `Could not save the check. ${failure.cause}`,
});

export default sessionDisplayCheckAction;
