import { For, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import switchSessionAccountAction, { switchAccountFailureText } from '../state/actions/switch-session-account.ts';
import { Button } from '../ui/Button.tsx';
import { Radio } from '../ui/Checkbox.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { SWITCH_ACCOUNT_HINT, accountChoiceLabel, accountSwitchRefused, accountSwitchStarted, initialSwitchAccountState, pickedAccount, switchAccountDisplayOf } from './switch-account-core.ts';

interface SwitchAccountOptions {
  sessionId: string;
  accounts: readonly AgentAccountStatus[];
  currentAccountId: string | null;
  signIn: ((accountId: string) => void) | null;
}

function SwitchAccountDialog(props: SwitchAccountOptions & { onClose: () => void }): JSX.Element {
  const dialogState = createSyncedSignal(initialSwitchAccountState(props.accounts, props.currentAccountId));
  const display = () => switchAccountDisplayOf(dialogState.read(), props.signIn !== null);
  let isMounted = true;

  onSettled(() => () => { isMounted = false; });

  const signInPicked = (): void => {
    const accountId = dialogState.peek().pickedAccountId;
    if (!accountId) return;
    props.onClose();
    props.signIn?.(accountId);
  };

  const switchToPicked = async (): Promise<void> => {
    const accountId = dialogState.peek().pickedAccountId;
    if (accountId === undefined) return;
    dialogState.update(accountSwitchStarted);
    const result = await switchSessionAccountAction({ id: props.sessionId, accountId });
    if (!isMounted) return;
    if (result.ok) {
      props.onClose();
      return;
    }
    dialogState.update((state) => accountSwitchRefused(state, accountId, switchAccountFailureText(result.error.message, result.refusedReply), result.refusedReply));
  };

  return (
    <Dialog
      title="Switch account"
      message={SWITCH_ACCOUNT_HINT}
      confirmLabel="Switch"
      canConfirm={display().canSwitch}
      closeOnConfirm={false}
      defaultAction="cancel"
      onConfirm={() => { void switchToPicked(); }}
      onClose={() => props.onClose()}
      actionsStart={<Button variant="secondary" label="Sign in" hidden={display().isSignInHidden} onClick={signInPicked} />}
    >
      <fieldset class="dialog-workspace-list" aria-label="Accounts">
        <For each={props.accounts}>
          {(account) => (
            <Radio
              name="session-account"
              value={account.accountId ?? ''}
              label={accountChoiceLabel(account)}
              checked={dialogState.read().pickedAccountId === account.accountId}
              onSelect={() => dialogState.update((state) => pickedAccount(state, account.accountId))}
            />
          )}
        </For>
      </fieldset>
      <div class="dialog-hint" role="status">{display().statusText}</div>
      <div class="dialog-error">{display().errorText}</div>
    </Dialog>
  );
}

export function showSwitchAccountDialog(options: SwitchAccountOptions): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let disposeIsland = (): void => {};
  const close = (): void => {
    disposeIsland();
    host.remove();
  };
  disposeIsland = mountIsland(host, () => SwitchAccountDialog({ ...options, onClose: close }));
}
