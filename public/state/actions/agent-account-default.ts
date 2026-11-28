import { defineAction } from '../define-action.ts';

interface AgentAccountDefaultInput {
  agent: string;
  accountId: string | null;
}

const agentAccountDefaultAction = defineAction<AgentAccountDefaultInput>({
  type: 'agent-account-default',
  payload: ({ agent, accountId }) => ({ agent, accountId }),
  noticeSource: 'Accounts',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default agentAccountDefaultAction;
