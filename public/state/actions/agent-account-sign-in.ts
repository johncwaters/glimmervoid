import { DEFAULT_REPLY_TIMEOUT_MS } from '../../action-status.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import agentAccountsCollection, { signInRequestKey } from '../collections/agent-accounts.ts';

interface AgentAccountSignInInput {
  accountId: string;
  describeFailure: (failure: ActionFailure) => string;
}

const agentAccountSignInAction = defineAction<AgentAccountSignInInput>({
  type: 'agent-account-sign-in',
  timeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
  payload: ({ accountId }) => ({ accountId }),
  optimistic: ({ accountId }, apply) => {
    apply(agentAccountsCollection, (draft) => {
      draft.signInRequestsInFlight.push(signInRequestKey('agent-account-sign-in', accountId));
    });
  },
  noticeSource: 'Accounts',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default agentAccountSignInAction;
