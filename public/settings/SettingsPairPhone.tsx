import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { encodeQrCode } from '#shared/qr-code-core.ts';
import { createActionStatus, requestWithStatus } from '../action-status.ts';
import { Button } from '../ui/Button.tsx';
import { CopyButton } from '../ui/CopyButton.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';

const QUIET_ZONE_MODULES = 4;

function qrPathOf(text: string): { pathData: string; sideModules: number } | null {
  const modules = encodeQrCode(text);
  if (modules === null) return null;
  const darkCells = modules.flatMap((rowCells, row) => rowCells.flatMap((isDark, column) => (isDark ? [`M${column + QUIET_ZONE_MODULES} ${row + QUIET_ZONE_MODULES}h1v1h-1z`] : [])));
  return { pathData: darkCells.join(''), sideModules: modules.length + QUIET_ZONE_MODULES * 2 };
}

function PairingQrCode(props: { url: string }): JSX.Element {
  return (
    <Show when={qrPathOf(props.url)} fallback={<p class="text-meta">This link is too long for a QR code; copy it instead.</p>}>
      {(qr) => (
        <svg class="settings-pair-phone-qr" viewBox={`0 0 ${qr().sideModules} ${qr().sideModules}`} role="img" aria-label="QR code for the pairing link" shape-rendering="crispEdges">
          <rect width={qr().sideModules} height={qr().sideModules} fill="#fff" />
          <path d={qr().pathData} fill="#000" />
        </svg>
      )}
    </Show>
  );
}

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
            <PairingQrCode url={url()} />
            <div class="settings-pair-phone-text">
              <p class="text-meta">Scan with the phone camera, or send yourself the link. Anyone who opens it gets full control of this machine.</p>
              <code class="text-meta settings-pair-phone-url">{url()}</code>
              <CopyButton text={url} label="Copy link" />
            </div>
          </div>
        )}
      </Show>
    </>
  );
}
