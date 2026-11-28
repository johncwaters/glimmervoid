import { For, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ACCOUNT_PAGE_URL, LINK_INSTALL_PARAM } from '#shared/cloud-account.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { Button, LinkButton } from '../ui/Button.tsx';
import { disclosureDescriptor } from '../ui/disclosure-core.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { deleteTelemetryData, isTelemetryDeletionSending, onTelemetryDeletionChanged, telemetryDeletionStatus } from './settings-panel-bridge.ts';
import { settingsPayload, websiteUrl } from './settings-panel-state.ts';
import { ACCOUNT_LINK_LABEL, TELEMETRY_SENT_DETAIL, accountLinkDisplayOf } from './settings-view-core.ts';

export function SettingsTelemetryData(): JSX.Element {
  const sentDetail = disclosureDescriptor({ class: 'settings-telemetry-sent' });
  const accountLink = accountLinkDisplayOf(settingsPayload.telemetryInstallId, ACCOUNT_PAGE_URL, LINK_INSTALL_PARAM);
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
      <details class={sentDetail.className} data-marker={sentDetail.marker}>
        <summary class={sentDetail.summaryClassName}>
          <span class={sentDetail.markerClassName} aria-hidden="true" />
          What is sent
        </summary>
        <div class={sentDetail.bodyClassName}>
          <For each={TELEMETRY_SENT_DETAIL}>{(line) => <p class="settings-view-setting-description">{line}</p>}</For>
        </div>
      </details>
      <a class="settings-about-link" href={websiteUrl('/privacy')} target="_blank" rel="noopener">Privacy details</a>
      <div class="settings-telegram-test">
        <span class="settings-view-setting-description">{accountLink.explanation}</span>
        {accountLink.href === null
          ? <Button variant="secondary" label={ACCOUNT_LINK_LABEL} action="link-glimmervoid-account" disabled />
          : <LinkButton variant="secondary" label={ACCOUNT_LINK_LABEL} href={accountLink.href} />}
      </div>
      <div class="settings-telegram-test">
        <Button variant="danger" label="Delete my data" action="delete-telemetry-data" disabled={isDeleting.read()} onClick={confirmDeletion} />
        {telemetryDeletionStatus.element}
      </div>
    </>
  );
}
