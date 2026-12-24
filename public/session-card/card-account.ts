import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import { BETWEEN_TURN_STATES } from '#shared/states.ts';
import type { SessionState } from '#shared/states.ts';
import switchSessionAccountAction from '../state/actions/switch-session-account.ts';
import { agentAccountsOf, onAgentAccountsChanged } from '../agent-logins.ts';
import { HOME_SERVER } from '../server-url.ts';
import { findSessionUi, sessionUIs } from './card-registry.ts';
import type { SessionUi } from './card-registry.ts';
import { openConfirmDialog } from './modal.ts';
import type { SessionAccountChoice } from './session-menu-core.ts';

type AccountSignIn = (agent: string, accountId: string) => void;
let openAccountSignIn: AccountSignIn | null = null;

export function setAccountSignIn(signIn: AccountSignIn) {
  openAccountSignIn = signIn;
}

function sessionAccountIdOf(ui: SessionUi): string | null {
  return ui.card.dataset.accountId ?? null;
}

function switchableAccountsOf(ui: SessionUi): AgentAccountStatus[] {
  if (!ui.agent || ui.server !== HOME_SERVER || ui.card.dataset.ephemeral !== undefined) return [];
  return agentAccountsOf(ui.agent).filter((account) => !account.isPending);
}

function canSwitchSessionAccount(ui: SessionUi, accounts: readonly AgentAccountStatus[]): boolean {
  return sessionAccountIdOf(ui) !== null || accounts.some((account) => account.accountId !== null);
}

export function sessionAccountChoices(ui: SessionUi): SessionAccountChoice[] {
  const accounts = switchableAccountsOf(ui);
  if (!canSwitchSessionAccount(ui, accounts)) return [];
  const currentAccountId = sessionAccountIdOf(ui);
  return accounts.map((account) => ({
    accountId: account.accountId,
    label: account.label,
    isCurrent: account.accountId === currentAccountId,
    isSignedOut: account.login.state === 'signed-out',
  }));
}

export function setSessionAccount(sessionId: unknown, accountId: string | null | undefined) {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  if (accountId) ui.card.dataset.accountId = accountId;
  if (!accountId) delete ui.card.dataset.accountId;
  ui.menu.refresh();
}

onAgentAccountsChanged(() => {
  for (const ui of sessionUIs.values()) ui.menu.refresh();
});

function sendAccountSwitch(sessionId: string, accountId: string | null) {
  void switchSessionAccountAction({ id: sessionId, accountId });
}

export function switchSessionAccount(ui: SessionUi, sessionId: string, accountId: string | null) {
  if (accountId === sessionAccountIdOf(ui)) return;
  const picked = switchableAccountsOf(ui).find((account) => account.accountId === accountId);
  if (!picked) return;
  if (picked.login.state === 'signed-out' && accountId !== null && ui.agent && openAccountSignIn) {
    openAccountSignIn(ui.agent, accountId);
    return;
  }
  if (BETWEEN_TURN_STATES.includes(ui.currentState as SessionState)) {
    sendAccountSwitch(sessionId, accountId);
    return;
  }
  openConfirmDialog({
    title: 'Switch account',
    message: `This agent is mid-turn. Switching stops it and resumes the conversation under ${picked.label}. Switch anyway?`,
    confirmLabel: 'Switch',
    onConfirm: () => sendAccountSwitch(sessionId, accountId),
  });
}
