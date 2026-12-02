import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { openAgentAccountDialog } from '../dialogs.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { Button } from '../ui/Button.tsx';
import { Radio } from '../ui/Checkbox.tsx';
import { Meter } from '../ui/Meter.tsx';
import { openRenameAccountDialog } from './RenameAccountDialog.tsx';
import { SettingsAccountMenu } from './SettingsAccountMenu.tsx';
import { confirmAccountRemovalCopy } from './settings-accounts-core.ts';
import type { AccountAgent, agentAccountCardsOf } from './settings-accounts-core.ts';
import { makeAgentAccountDefault, removeAgentAccount } from './settings-panel-bridge.ts';

interface SettingsAccountRowProps {
  agent: AccountAgent;
  agentLabel: string;
  row: ReturnType<typeof agentAccountCardsOf>[number]['rows'][number];
}

export function SettingsAccountRow(props: SettingsAccountRowProps): JSX.Element {
  const account = props.row.account;
  const confirmRemoval = (): void => {
    const copy = confirmAccountRemovalCopy(props.agentLabel, account);
    openConfirmDialog({ title: copy.title, message: copy.message, confirmLabel: 'Remove', danger: true, onConfirm: () => { void removeAgentAccount(account); } });
  };
  return (
    <div class="settings-accounts-row" data-signed-in={String(props.row.isSignedIn)} data-has-default-choice={String(props.row.hasDefaultChoice)}>
      <Show when={props.row.hasDefaultChoice}>
        <Radio name={props.row.radioName} value={props.row.radioValue} label="" accessibleName={props.row.radioAccessibleName} checked={account.isDefault} disabled={props.row.isRadioDisabled} onSelect={() => { void makeAgentAccountDefault(props.agent, account); }} />
      </Show>
      <div class="settings-accounts-body">
        <div class="settings-accounts-name">
          <span class="settings-accounts-swatch" ref={(element) => { element.style.background = props.row.swatchColor; }} />
          {account.label}
        </div>
        <div class="settings-accounts-sub">{props.row.subText}</div>
      </div>
      <div class="settings-accounts-action">
        <Show when={props.row.isSignedIn}>
          <Show when={props.row.planMeters} fallback={<div class="settings-accounts-no-reading">No reading yet</div>}>
            {(meters) => (
              <div class="settings-accounts-meters">
                <For each={meters()}>
                  {(meter) => (
                    <div class="settings-accounts-meter">
                      <span class="settings-accounts-meter-label">{meter.label}</span>
                      <Meter value={meter.value} tone={meter.tone} label={meter.ariaLabel} />
                      <span class="settings-accounts-meter-value">{meter.percentText}</span>
                    </div>
                  )}
                </For>
              </div>
            )}
          </Show>
        </Show>
        <Show when={props.row.signInAccountId}>
          {(accountId) => <Button variant="secondary" size="small" label="Sign in" action="sign-in-agent-account" onClick={() => openAgentAccountDialog(props.agent, accountId())} />}
        </Show>
      </div>
      <Show when={props.row.menuKey} fallback={<span />}>
        {(menuKey) => {
          const accountId = props.row.menuAccountId;
          return (
            <SettingsAccountMenu
              menuKey={menuKey()}
              label={props.row.menuLabel}
              onRename={() => openRenameAccountDialog(props.agent, accountId, account.label)}
              onSignInAgain={accountId === null ? undefined : () => openAgentAccountDialog(props.agent, accountId)}
              onRemove={accountId === null ? undefined : confirmRemoval}
            />
          );
        }}
      </Show>
    </div>
  );
}
