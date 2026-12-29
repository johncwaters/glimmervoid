import type { SignInAgent } from '#shared/contracts/control-messages.ts';
import { DEFAULT_REPLY_TIMEOUT_MS } from '../../action-status.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import agentAccountsCollection, { signInRequestKey } from '../collections/agent-accounts.ts';

interface AgentAccountCodeInput {
  agent: SignInAgent;
  accountId: string | null;
  code: string;
  describeFailure: (failure: ActionFailure) => string;
}

const agentAccountCodeAction = defineAction<AgentAccountCodeInput>({
  type: 'agent-account-code',
  timeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
  payload: ({ agent, accountId, code }) => ({ agent, accountId, code }),
  optimistic: ({ agent, accountId }, apply) => {
    apply(agentAccountsCollection, (draft) => {
      draft.signInRequestsInFlight.push(signInRequestKey('agent-account-code', accountId ?? agent));
    });
  },
  noticeSource: 'Accounts',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default agentAccountCodeAction;
