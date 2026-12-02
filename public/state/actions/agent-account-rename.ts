import { defineAction } from '../define-action.ts';

interface AgentAccountRenameInput {
  accountId: string | null;
  label: string;
  agent?: string;
}

const agentAccountRenameAction = defineAction<AgentAccountRenameInput>({
  type: 'agent-account-rename',
  payload: ({ accountId, label, agent }) => (agent === undefined ? { accountId, label } : { accountId, label, agent }),
  noticeSource: 'Accounts',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default agentAccountRenameAction;
