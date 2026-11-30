import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';

interface SwitchAccountState {
  pickedAccountId: string | null | undefined;
  isSwitching: boolean;
  errorText: string;
  isSignInOffered: boolean;
}

export const SWITCH_ACCOUNT_HINT = 'Switching restarts the agent under the account you pick and resumes its conversation.';

export function accountChoiceLabel(account: AgentAccountStatus): string {
  return account.login.state === 'signed-out' ? `${account.label} (signed out)` : account.label;
}

export function initialSwitchAccountState(accounts: readonly AgentAccountStatus[], currentAccountId: string | null): SwitchAccountState {
  const isCurrentListed = accounts.some((account) => account.accountId === currentAccountId);
  return { pickedAccountId: isCurrentListed ? currentAccountId : undefined, isSwitching: false, errorText: '', isSignInOffered: false };
}

export function pickedAccount(state: SwitchAccountState, accountId: string | null): SwitchAccountState {
  return { ...state, pickedAccountId: accountId };
}

export function accountSwitchStarted(state: SwitchAccountState): SwitchAccountState {
  return { ...state, isSwitching: true, errorText: '', isSignInOffered: false };
}

export function accountSwitchRefused(state: SwitchAccountState, accountId: string | null, errorText: string, refusedReply: ServerMessage | null): SwitchAccountState {
  const needsSignIn = refusedReply?.type === 'switch-session-account-result' && refusedReply.needsSignIn === true;
  return { ...state, isSwitching: false, errorText, isSignInOffered: accountId !== null && needsSignIn };
}

export function switchAccountDisplayOf(state: SwitchAccountState, canSignIn: boolean) {
  return {
    canSwitch: state.pickedAccountId !== undefined && !state.isSwitching,
    isSignInHidden: !canSignIn || !state.isSignInOffered,
    statusText: state.isSwitching ? 'Checking the sign-in, then restarting.' : '',
    errorText: state.errorText,
  };
}
