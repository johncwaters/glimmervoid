import type { ConnectableAgent } from '#shared/contracts/control-messages.ts';
import { DEFAULT_REPLY_TIMEOUT_MS } from '../../action-status.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import agentAccountsCollection, { signInRequestKey } from '../collections/agent-accounts.ts';

interface AgentAccountAddInput {
  agent: ConnectableAgent;
  describeFailure: (failure: ActionFailure) => string;
}

const agentAccountAddAction = defineAction<AgentAccountAddInput>({
  type: 'agent-account-add',
  timeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
  payload: ({ agent }) => ({ agent }),
  optimistic: ({ agent }, apply) => {
    apply(agentAccountsCollection, (draft) => {
      draft.signInRequestsInFlight.push(signInRequestKey('agent-account-add', agent));
    });
  },
  noticeSource: 'Accounts',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default agentAccountAddAction;
