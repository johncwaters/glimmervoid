import { DEFAULT_REPLY_TIMEOUT_MS } from '../../action-status.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import agentAccountsCollection, { signInRequestKey } from '../collections/agent-accounts.ts';

interface AgentAccountCodeInput {
  accountId: string;
  code: string;
  describeFailure: (failure: ActionFailure) => string;
}

const agentAccountCodeAction = defineAction<AgentAccountCodeInput>({
  type: 'agent-account-code',
  timeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
  payload: ({ accountId, code }) => ({ accountId, code }),
  optimistic: ({ accountId }, apply) => {
    apply(agentAccountsCollection, (draft) => {
      draft.signInRequestsInFlight.push(signInRequestKey('agent-account-code', accountId));
    });
  },
  noticeSource: 'Accounts',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default agentAccountCodeAction;
