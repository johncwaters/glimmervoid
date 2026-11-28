import { defineAction } from '../define-action.ts';

interface AgentAccountRemoveInput {
  accountId: string | null;
}

const agentAccountRemoveAction = defineAction<AgentAccountRemoveInput>({
  type: 'agent-account-remove',
  payload: ({ accountId }) => ({ accountId }),
  noticeSource: 'Accounts',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default agentAccountRemoveAction;
