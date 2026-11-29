import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import { agentAccountsOf, onAgentAccountsChanged } from '../agent-logins.ts';
import switchSessionAccountAction, { switchAccountFailureText } from '../state/actions/switch-session-account.ts';
import { el } from '../dom-helpers.ts';
import { writeHiddenIfChanged, writeTextIfChanged } from '../status-paint.ts';
import { button } from '../ui/button.ts';
import { radio } from '../ui/checkbox.ts';
import { findSessionUi, sessionUIs } from './card-registry.ts';
import { queryCardPart } from './card-dom.ts';
import type { SessionUi } from './card-registry.ts';
import { buildDialogShell } from './modal.ts';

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

function buildAccountChoice(account: AgentAccountStatus, currentAccountId: string | null): HTMLLabelElement {
  const isSignedOut = account.login.state === 'signed-out';
  return radio({
    name: 'session-account',
    value: account.accountId ?? '',
    label: isSignedOut ? `${account.label} (signed out)` : account.label,
    checked: account.accountId === currentAccountId,
  }).element;
}

export function openSwitchAccountDialog(sessionId: string) {
  const ui = findSessionUi(sessionId);
  if (!ui?.agent) return;
  const agent = ui.agent;
  const accounts = switchableAccountsOf(ui);
  const currentAccountId = sessionAccountIdOf(ui);
  const { overlay, dialog, close, actions, btnCancel } = buildDialogShell({ title: 'Switch account' });
  const hint = el('p', 'dialog-message', 'Switching restarts the agent under the account you pick and resumes its conversation.');
  const listEl = el('fieldset', 'dialog-workspace-list');
  listEl.setAttribute('aria-label', 'Accounts');
  for (const account of accounts) listEl.append(buildAccountChoice(account, currentAccountId));
  const statusEl = el('div', 'dialog-hint');
  statusEl.setAttribute('role', 'status');
  const errorEl = el('div', 'dialog-error');
  const btnSignIn = button({ variant: 'secondary', label: 'Sign in', hidden: true });
  const btnSwitch = button({ variant: 'primary', label: 'Switch' });
  actions.append(btnSignIn, btnSwitch);
  dialog.append(hint, listEl, statusEl, errorEl, actions);

  const pickedAccountId = () => {
    const picked = listEl.querySelector<HTMLInputElement>('input:checked');
    if (!picked) return undefined;
    return picked.value === '' ? null : picked.value;
  };

  btnCancel.addEventListener('click', close);
  btnSignIn.addEventListener('click', () => {
    const accountId = pickedAccountId();
    if (!accountId) return;
    close();
    openAccountSignIn?.(agent, accountId);
  });
  btnSwitch.addEventListener('click', () => {
    const accountId = pickedAccountId();
    if (accountId === undefined) return;
    errorEl.textContent = '';
    btnSignIn.hidden = true;
    btnSwitch.disabled = true;
    statusEl.textContent = 'Checking the sign-in, then restarting.';
    void switchSessionAccountAction({ id: sessionId, accountId }).then((result) => {
      if (!overlay.isConnected) return;
      if (result.ok) {
        close();
        return;
      }
      const refusedReply = result.refusedReply;
      btnSwitch.disabled = false;
      statusEl.textContent = '';
      errorEl.textContent = switchAccountFailureText(result.error.message, refusedReply);
      btnSignIn.hidden = openAccountSignIn === null || !accountId || refusedReply?.type !== 'switch-session-account-result' || refusedReply.needsSignIn !== true;
    });
  });
  requestAnimationFrame(() => btnCancel.focus());
}
