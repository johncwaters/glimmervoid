import { For, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { openConfirmDialog } from '../session-card/modal.ts';
import { Button } from '../ui/Button.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { deleteTelemetryData, isTelemetryDeletionSending, onTelemetryDeletionChanged, telemetryDeletionStatus } from './settings-panel-bridge.ts';
import { websiteUrl } from './settings-panel-state.ts';
import { TELEMETRY_SENT_DETAIL } from './settings-view-core.ts';

export function SettingsTelemetryData(): JSX.Element {
  const isDeleting = createSyncedSignal(isTelemetryDeletionSending());
  onSettled(() => onTelemetryDeletionChanged(() => isDeleting.update(isTelemetryDeletionSending)));
  const confirmDeletion = (): void => openConfirmDialog({
    title: 'Delete your usage data?',
    message: 'We delete everything collected under this install. New usage starts under a new id.',
    confirmLabel: 'Delete my data',
    danger: true,
    onConfirm: () => { void deleteTelemetryData(); },
  });
  return (
    <>
      <Disclosure
        summary="What is sent"
        class="settings-telemetry-sent"
        body={() => <For each={TELEMETRY_SENT_DETAIL}>{(line) => <p class="settings-view-setting-description">{line}</p>}</For>}
      />
      <a class="settings-about-link" href={websiteUrl('/privacy')} target="_blank" rel="noopener">Privacy details</a>
      <div class="settings-telegram-test">
        <Button variant="danger" label="Delete my data" action="delete-telemetry-data" disabled={isDeleting.read()} onClick={confirmDeletion} />
        {telemetryDeletionStatus.element}
      </div>
    </>
  );
}
