import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createActionStatus, requestWithStatus } from '../action-status.ts';
import { Button } from '../ui/Button.tsx';
import { CopyButton } from '../ui/CopyButton.tsx';
import { QrCode } from '../ui/QrCode.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';

export function SettingsPairPhone(): JSX.Element {
  const mintStatus = createActionStatus('settings-pair-phone-status');
  const isMinting = createSyncedSignal(false);
  const pairingUrl = createSyncedSignal('');
  const mintLink = async (): Promise<void> => {
    isMinting.update(() => true);
    pairingUrl.update(() => '');
    const reply = await requestWithStatus('mint-pairing-link', {}, mintStatus, { busyText: 'Making a pairing link.' });
    isMinting.update(() => false);
    if (reply?.type !== 'pairing-link-minted') return;
    if (!reply.ok || !reply.url) {
      mintStatus.show('error', reply.error ?? 'The server made no link.');
      return;
    }
    pairingUrl.update(() => reply.url ?? '');
  };
  return (
    <>
      <div class="settings-telegram-test">
        <Button variant="secondary" label="Pair a phone" action="pair-phone" disabled={isMinting.read()} onClick={() => { void mintLink(); }} />
        {mintStatus.element}
      </div>
      <Show when={pairingUrl.read()}>
        {(url) => (
          <div class="settings-pair-phone-link">
            <QrCode text={url()} label="QR code for the pairing link" />
            <div class="settings-pair-phone-text">
              <p class="text-meta">Anyone with this link controls this machine.</p>
              <CopyButton text={url} label="Copy link" />
            </div>
          </div>
        )}
      </Show>
    </>
  );
}
