import { DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from './action-status.ts';
import { sendControlRequest } from './control-ws.ts';
import { ConnectableAgent } from '#shared/contracts/control-messages.ts';
import type { SignInAgent } from '#shared/contracts/control-messages.ts';
import agentAccountCancelAction from './state/actions/agent-account-cancel.ts';
import agentAccountCodeAction from './state/actions/agent-account-code.ts';
import agentAccountSignInAction from './state/actions/agent-account-sign-in.ts';
import { agentAccountStatuses, watchAgentAccounts } from './state/collections/agent-accounts.ts';
import type { ActionFailure, ActionResult } from './state/define-action.ts';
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

const SIGN_IN_FAILED_TEXT = 'The sign-in did not go through.';

export function serverDidNotAnswerText(failure: ActionFailure): string {
  return `The server did not answer (${requestFailureText(new Error(failure.cause), DEFAULT_REPLY_TIMEOUT_MS)}).`;
}

export function signInFailureText(failure: ActionFailure): string {
  const reply = failure.refusedReply;
  if (reply === null) return serverDidNotAnswerText(failure);
  return reply.type === 'agent-accounts-result' && reply.error ? reply.error : SIGN_IN_FAILED_TEXT;
}

export function machineSignInOf(agent: SignInAgent) {
  const target = { agent, accountId: null, describeFailure: signInFailureText };
  const refusalOf = (outcome: ActionResult) => (outcome.ok ? null : signInFailureText(outcome));
  return {
    start: () => agentAccountSignInAction(target).then(refusalOf),
    stop: () => agentAccountCancelAction(target).then(refusalOf),
    submitCode: (code: string) => agentAccountCodeAction({ ...target, code }).then(refusalOf),
  };
}

export function agentAccountSummary(account: AgentAccountStatus | null): string {
  if (!account) return 'Start sign-in to add the account.';
  if (account.login.state === 'signed-in') return `Signed in as ${account.label}${account.detail ? ` (${account.detail})` : ''}.`;
  if (account.login.state === 'connecting') return account.login.reason ?? 'The sign-in is waiting for you.';
  if (account.login.state === 'failed') return account.login.reason ?? 'The sign-in failed.';
  return account.login.reason ?? `${account.label} is signed out.`;
}
