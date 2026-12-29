import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import type { SlotListbox } from './add-session-picker-core.ts';

export interface AccountSlotOption {
  readonly key: string;
  readonly value: string;
  readonly label: string;
  readonly metaText: string | null;
}

interface AccountChoice {
  readonly selectedAgentId: string;
  readonly operatorAccountChoice: { readonly agentId: string; readonly accountId: string } | null;
  readonly shownAccountValue: string;
}

export function pickableAccountsOf(accounts: readonly AgentAccountStatus[]): AgentAccountStatus[] {
  const nonPending = accounts.filter((account) => !account.isPending);
  return nonPending.some((account) => account.accountId !== null) ? nonPending : [];
}

export function resolveShownAccountValue(choice: AccountChoice, accounts: readonly AgentAccountStatus[]): string {
  const pickable = pickableAccountsOf(accounts);
  const chosenValue = choice.operatorAccountChoice?.agentId === choice.selectedAgentId ? choice.operatorAccountChoice.accountId : null;
  const defaultValue = pickable.find((account) => account.isDefault)?.accountId ?? '';
  const isChosenListed = chosenValue !== null && pickable.some((account) => (account.accountId ?? '') === chosenValue);
  return isChosenListed ? chosenValue : defaultValue;
}

export function accountForStartOf(choice: AccountChoice, accounts: readonly AgentAccountStatus[]): AgentAccountStatus | null {
  const nonPending = accounts.filter((account) => !account.isPending);
  if (pickableAccountsOf(accounts).length <= 1) return nonPending.find((account) => account.isDefault) ?? null;
  return nonPending.find((account) => (account.accountId ?? '') === choice.shownAccountValue) ?? null;
}

function accountKeyOf(accountValue: string): string {
  return `account:${accountValue}`;
}

export function accountSlotListboxOf(choice: Pick<AccountChoice, 'shownAccountValue'>, accounts: readonly AgentAccountStatus[]): SlotListbox<AccountSlotOption> {
  return {
    options: pickableAccountsOf(accounts).map((account) => {
      const value = account.accountId ?? '';
      return {
        key: accountKeyOf(value),
        value,
        label: account.label,
        metaText: account.login.state === 'signed-out' ? 'signed out' : null,
      };
    }),
    pickedKeys: [accountKeyOf(choice.shownAccountValue)],
  };
}
