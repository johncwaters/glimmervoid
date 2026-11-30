import type { SecretDecision } from '#shared/contracts/secrets.ts';
import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { requestSecretDecision, secretDecisionTimeoutMs } from '../secret-decision-request.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

const secretDecisionAction = defineAction<SecretDecision>({
  type: 'secret-decision',
  payload: ({ id, choice, names, newValuesByName }) => ({ id, choice, names, newValuesByName }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('secret-decision', id));
    });
  },
  timeoutMs: secretDecisionTimeoutMs,
  request: requestSecretDecision,
  noticeSource: 'Secrets',
  noticeSessionId: ({ id }) => id,
  rollbackNotice: (error) => errorMessage(error),
});

export default secretDecisionAction;
