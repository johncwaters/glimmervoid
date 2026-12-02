import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { DetailsBlock } from '../ui/Disclosure.tsx';
import { Button } from '../ui/Button.tsx';
import { runVaultTest, vaultTest, vaultTestStatus } from './secrets-settings.ts';

export function VaultConnection(props: { sourceLabel: string; lookIn: () => string }): JSX.Element {
  return (
    <>
      <p class="settings-view-setting-description">Source: {props.sourceLabel}</p>
      <div class="settings-telegram-test">
        <Button variant="secondary" label="Test connection" action="test-vault-connection" disabled={vaultTest.read().isBusy} onClick={() => { void runVaultTest(props.lookIn()); }} />
        {vaultTestStatus.element}
      </div>
      <div class="settings-vault-test-detail">
        <Show when={vaultTest.read().detail}>{(detail) => <DetailsBlock class="settings-vault-test-details" text={detail()} />}</Show>
      </div>
    </>
  );
}
