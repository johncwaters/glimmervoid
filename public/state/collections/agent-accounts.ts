import { AgentAccountStatuses } from '#shared/contracts/agent-accounts.ts';
import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import { defineCollection, watchCollection } from '../define-collection.ts';

interface AgentAccountsCollectionState {
  accounts: AgentAccountStatus[];
  signInRequestsInFlight: string[];
}

const INITIAL_STATE: AgentAccountsCollectionState = {
  accounts: [],
  signInRequestsInFlight: [],
};

const agentAccountsCollection = defineCollection<AgentAccountsCollectionState>({
  name: 'agent-accounts',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'agent-accounts') return;
    const parsed = AgentAccountStatuses.safeParse(message.accounts);
    if (!parsed.success) return;
    draft.accounts = parsed.data;
  },
});

export function signInRequestKey(type: string, target: string): string {
  return `${type}:${target}`;
}

export function agentAccountStatuses(): readonly AgentAccountStatus[] {
  return agentAccountsCollection.state.accounts;
}

export function watchAgentAccounts(listener: () => void): () => void {
  return watchCollection(agentAccountsCollection, (state) => JSON.stringify(state.accounts), () => listener());
}

export default agentAccountsCollection;
