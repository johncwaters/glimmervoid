import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface SignInStartInput {
  id: string;
  timeoutMs: number;
  describeFailure: (failure: ActionFailure) => string;
}

const signInStartAction = defineAction<SignInStartInput>({
  type: 'sign-in-start',
  payload: ({ id }) => ({ id }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('sign-in-start', id));
    });
  },
  isReplyOk: (reply) => reply.type === 'sign-in-start-result' && reply.ok,
  timeoutMs: ({ timeoutMs }) => timeoutMs,
  noticeSource: 'Sign in',
  noticeSessionId: ({ id }) => id,
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default signInStartAction;
