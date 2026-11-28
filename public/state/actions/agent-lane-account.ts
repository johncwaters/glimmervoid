import { defineAction } from '../define-action.ts';

interface AgentLaneAccountInput {
  lane: string;
  followsDefault: boolean;
  accountId: string | null;
}

const agentLaneAccountAction = defineAction<AgentLaneAccountInput>({
  type: 'agent-lane-account',
  payload: ({ lane, followsDefault, accountId }) => ({ lane, followsDefault, accountId }),
  noticeSource: 'Accounts',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default agentLaneAccountAction;
