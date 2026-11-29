import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface SetWorkspaceReposInput {
  id: string;
  repos: string[];
}

export function setWorkspaceReposFailureText(errorText: string, refusedReply: ServerMessage | null): string {
  if (!refusedReply) return `Could not update the workspace: ${errorText}`;
  const failure = refusedReply.type === 'set-workspace-repos-result' ? refusedReply.error : null;
  return failure || 'Could not update the workspace.';
}

const setWorkspaceReposAction = defineAction<SetWorkspaceReposInput>({
  type: 'set-workspace-repos',
  payload: ({ id, repos }) => ({ id, repos }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('set-workspace-repos', id));
    });
  },
  isReplyOk: (reply) => reply.type === 'set-workspace-repos-result' && reply.ok,
  noticeSource: 'Workspace repositories',
  noticeSessionId: ({ id }) => id,
  rollbackNotice: (error, _input, failure) => setWorkspaceReposFailureText(errorMessage(error), failure.refusedReply),
});

export default setWorkspaceReposAction;
