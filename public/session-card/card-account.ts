import { DEFAULT_LOCAL_ACCOUNT_LABEL } from '#shared/contracts/agent-accounts.ts';
import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import { agentAccountsOf, onAgentAccountsChanged } from '../agent-logins.ts';
import { findSessionUi, sessionUIs } from './card-registry.ts';
import type { SessionUi } from './card-registry.ts';
import { showSwitchAccountDialog } from './SwitchAccountDialog.tsx';

type AccountSignIn = (agent: string, accountId: string) => void;
let openAccountSignIn: AccountSignIn | null = null;

export function setAccountSignIn(signIn: AccountSignIn) {
  openAccountSignIn = signIn;
}

function sessionAccountIdOf(ui: SessionUi): string | null {
  return ui.card.dataset.accountId ?? null;
}

function switchableAccountsOf(ui: SessionUi): AgentAccountStatus[] {
  if (!ui.agent || ui.card.dataset.ephemeral !== undefined) return [];
  return agentAccountsOf(ui.agent).filter((account) => !account.isPending);
}

function sessionAccountLabelOf(ui: SessionUi, accounts: readonly AgentAccountStatus[]): string {
  const accountId = sessionAccountIdOf(ui);
  return accounts.find((account) => account.accountId === accountId)?.label ?? accountId ?? DEFAULT_LOCAL_ACCOUNT_LABEL;
}

export function canSwitchSessionAccount(ui: SessionUi): boolean {
  return sessionAccountIdOf(ui) !== null || switchableAccountsOf(ui).some((account) => account.accountId !== null);
}

export function paintSessionAccount(ui: SessionUi) {
  ui.account.show(canSwitchSessionAccount(ui) ? sessionAccountLabelOf(ui, switchableAccountsOf(ui)) : null);
  ui.menu.refresh();
}

export function setSessionAccount(sessionId: unknown, accountId: string | null | undefined) {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  if (accountId) ui.card.dataset.accountId = accountId;
  if (!accountId) delete ui.card.dataset.accountId;
  paintSessionAccount(ui);
}

onAgentAccountsChanged(() => {
  for (const ui of sessionUIs.values()) paintSessionAccount(ui);
});

export function openSwitchAccountDialog(sessionId: string) {
  const ui = findSessionUi(sessionId);
  if (!ui?.agent) return;
  const { agent } = ui;
  const signIn = openAccountSignIn;
  showSwitchAccountDialog({
    sessionId,
    accounts: switchableAccountsOf(ui),
    currentAccountId: sessionAccountIdOf(ui),
    signIn: signIn && ((accountId) => signIn(agent, accountId)),
  });
}
