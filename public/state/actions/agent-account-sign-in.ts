import type { SignInAgent } from '#shared/contracts/control-messages.ts';
import { DEFAULT_REPLY_TIMEOUT_MS } from '../../action-status.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import agentAccountsCollection, { signInRequestKey } from '../collections/agent-accounts.ts';

interface AgentAccountSignInInput {
  agent: SignInAgent;
  accountId: string | null;
  describeFailure: (failure: ActionFailure) => string;
}

const agentAccountSignInAction = defineAction<AgentAccountSignInInput>({
  type: 'agent-account-sign-in',
  timeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
  payload: ({ agent, accountId }) => ({ agent, accountId }),
  optimistic: ({ agent, accountId }, apply) => {
    apply(agentAccountsCollection, (draft) => {
      draft.signInRequestsInFlight.push(signInRequestKey('agent-account-sign-in', accountId ?? agent));
    });
  },
  noticeSource: 'Accounts',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default agentAccountSignInAction;
