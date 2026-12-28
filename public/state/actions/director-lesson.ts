import type { DirectorLessonScope } from '#shared/contracts/director.ts';
import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';

export interface DirectorLessonActionInput {
  action: 'upsert' | 'delete';
  id?: string;
  scope?: DirectorLessonScope;
  projectPath?: string | null;
  text?: string;
  enabled?: boolean;
}

const directorLessonAction = defineAction<DirectorLessonActionInput>({
  type: 'director-lesson',
  carryWindowMs: 0,
  payload: (input) => ({
    action: input.action,
    ...(input.id !== undefined ? { id: input.id } : {}),
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.projectPath !== undefined ? { projectPath: input.projectPath } : {}),
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  }),
  isReplyOk: (reply) => reply.type === 'director-action-result' && reply.ok,
  noticeSource: 'Director',
  rollbackNotice: (error) => `Could not update Director rule: ${errorMessage(error)}`,
});

export default directorLessonAction;
