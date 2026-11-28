import { defineAction } from '../define-action.ts';

interface AgentAccountRenameInput {
  accountId: string;
  label: string;
}

const agentAccountRenameAction = defineAction<AgentAccountRenameInput>({
  type: 'agent-account-rename',
  payload: ({ accountId, label }) => ({ accountId, label }),
  noticeSource: 'Accounts',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default agentAccountRenameAction;
