import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import { agentAccountsOf, onAgentAccountsChanged } from '../agent-logins.ts';
import { writeHiddenIfChanged, writeTextIfChanged } from '../status-paint.ts';
import { findSessionUi, sessionUIs } from './card-registry.ts';
import { queryCardPart } from './card-dom.ts';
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
  return accounts.find((account) => account.accountId === accountId)?.label ?? accountId ?? 'This machine';
}

export function paintSessionAccount(ui: SessionUi) {
  const accounts = switchableAccountsOf(ui);
  const isShown = accounts.some((account) => account.accountId !== null) || sessionAccountIdOf(ui) !== null;
  const chip = queryCardPart(ui.card, '.session-account');
  const switchButton = queryCardPart(ui.card, '.session-account-switch');
  const menuItem = queryCardPart(ui.card, '.overflow-switch-account');
  if (chip) {
    writeTextIfChanged(chip, isShown ? sessionAccountLabelOf(ui, accounts) : '');
    writeHiddenIfChanged(chip, !isShown);
  }
  if (switchButton) writeHiddenIfChanged(switchButton, !isShown);
  menuItem?.classList.toggle('visible', isShown);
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
