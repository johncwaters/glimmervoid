import { DEFAULT_REPLY_TIMEOUT_MS } from './action-status.ts';
import { sendControlRequest } from './control-ws.ts';
import { ConnectableAgent } from '#shared/contracts/control-messages.ts';
import { agentAccountStatuses, watchAgentAccounts } from './state/collections/agent-accounts.ts';
import { applyCollectionServerMessage } from './state/define-collection.ts';
import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';

export const CONNECTABLE_AGENT_NAMES: Readonly<Record<ConnectableAgent, string>> = Object.freeze({ 'claude-code': 'Claude Code', codex: 'Codex' });

export function connectableAgentOf(agentId: string): ConnectableAgent | null {
  const parsed = ConnectableAgent.safeParse(agentId);
  return parsed.success ? parsed.data : null;
}

export function agentAccountsOf(agent: string): AgentAccountStatus[] {
  return agentAccountStatuses().filter((account) => account.agent === agent);
}

export function agentAccountOf(accountId: string): AgentAccountStatus | null {
  return agentAccountStatuses().find((account) => account.accountId === accountId) ?? null;
}

export function onAgentAccountsChanged(listener: () => void): () => void {
  return watchAgentAccounts(listener);
}

export function refreshAgentAccounts() {
  sendControlRequest('get-agent-accounts', {}, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS })
    .then((reply) => { if (reply.type === 'agent-accounts') applyCollectionServerMessage('agent-accounts', reply); })
    .catch(() => {});
}

export function agentAccountSummary(account: AgentAccountStatus | null): string {
  if (!account) return 'Start sign-in to add the account.';
  if (account.login.state === 'signed-in') return `Signed in as ${account.label}${account.detail ? ` (${account.detail})` : ''}.`;
  if (account.login.state === 'connecting') return account.login.reason ?? 'The sign-in is waiting for you.';
  if (account.login.state === 'failed') return account.login.reason ?? 'The sign-in failed.';
  return account.login.reason ?? `${account.label} is signed out.`;
}
