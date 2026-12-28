import { Show, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { el } from '../dom-helpers.ts';
import { canAskNotificationPermission, ensureNotificationPermission, notificationPermissionHint } from '../notifications.ts';
import { VaultConnection } from '../secrets/VaultConnection.tsx';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { Message } from '../ui/Message.tsx';
import { Tag } from '../ui/Tag.tsx';
import { SettingsPushDelivery } from './SettingsPushDelivery.tsx';
import { SettingsReadoutLines } from './SettingsReadoutLines.tsx';
import { SettingsSpeechEngine } from './SettingsSpeechEngine.tsx';
import { SettingsTelegramDelivery } from './SettingsTelegramDelivery.tsx';
import { SettingsTelemetryData } from './SettingsTelemetryData.tsx';
import { readUsageStatusLines } from './settings-panel-bridge.ts';
import { refreshRowOrPage } from './settings-panel-navigation.ts';
import { settingsPayload } from './settings-panel-state.ts';
import { statusSlotKindOf } from './settings-view-core.ts';
import { isSlackConfigured, posthogStatusTagsOf } from './settings-status-core.ts';

function mountedSlot(className: string, render: () => JSX.Element): HTMLElement {
  const host = el('div', className);
  mountIsland(host, render);
  return host;
}

function NotificationPermissionSlot(props: { onAnswered: () => void }): JSX.Element {
  const [isRequesting, setIsRequesting] = createSignal(false);
  const [revision, setRevision] = createSignal(0);
  const hint = () => {
    revision();
    return notificationPermissionHint();
  };
  const canAsk = () => {
    revision();
    return canAskNotificationPermission();
  };
  const requestPermission = (): void => {
    setIsRequesting(true);
    void ensureNotificationPermission().then(() => {
      setIsRequesting(false);
      setRevision((count) => count + 1);
      props.onAnswered();
    });
  };
  return (
    <Show
      when={hint()}
      fallback={(
        <Show when={canAsk()}>
          <Button
            variant="secondary"
            label="Enable desktop notifications"
            disabled={isRequesting()}
            onClick={requestPermission}
          />
        </Show>
      )}
    >
      {(hintText) => <p class="notification-permission-hint text-meta text-text-muted">{hintText()}</p>}
    </Show>
  );
}

function notificationPermissionSlot(setting: SettingsSetting): HTMLElement | null {
  if (!notificationPermissionHint() && !canAskNotificationPermission()) return null;
  return mountedSlot(
    'notification-permission settings-view-status-slot',
    () => <NotificationPermissionSlot onAnswered={() => refreshRowOrPage(setting, { force: true })} />,
  );
}

export function buildStatusSlot(setting: SettingsSetting): HTMLElement | null {
  const slot = statusSlotKindOf(setting, settingsPayload);
  switch (slot.kind) {
    case 'none':
      return null;
    case 'usage-last-report':
      return mountedSlot('settings-view-status-block settings-view-status-slot', () => SettingsReadoutLines({ title: 'Last report', lines: readUsageStatusLines() }));
    case 'desktop-notifications':
      return notificationPermissionSlot(setting);
    case 'push-delivery':
      return mountedSlot('settings-view-status-slot settings-push-delivery', () => SettingsPushDelivery());
    case 'telemetry-enabled':
      return mountedSlot('settings-view-status-slot settings-telemetry-data', () => SettingsTelemetryData());
    case 'telegram-delivery':
      return mountedSlot('settings-view-status-slot settings-telegram-delivery', () => SettingsTelegramDelivery());
    case 'slack-delivery':
      return mountedSlot('settings-view-status-slot settings-telegram-delivery', () => {
        const isConfigured = isSlackConfigured(settingsPayload);
        return (
          <>
            <div class="settings-telegram-test">
              <Tag text={isConfigured ? 'Configured' : 'Not configured'} tone={isConfigured ? 'accent' : 'muted'} />
            </div>
            <Show when={slot.envWarningText !== ''}>
              <Message tone="warning" text={slot.envWarningText} />
            </Show>
          </>
        );
      });
    case 'speech-engine':
      return mountedSlot('settings-view-status-slot', () => SettingsSpeechEngine());
    case 'posthog-status':
      return mountedSlot('settings-view-status-slot', () => {
        const tags = posthogStatusTagsOf(settingsPayload);
        return (
          <div class="settings-telegram-test">
            <Tag text={tags.monitoring.text} tone={tags.monitoring.tone} />
            <Tag text={tags.watcher.text} tone={tags.watcher.tone} />
          </div>
        );
      });
    case 'vault-connection':
      return mountedSlot('settings-view-status-slot settings-vault-connection', () => VaultConnection());
    case 'secret-env':
      return mountedSlot('settings-view-status-slot', () => Message({ tone: 'warning', text: slot.envWarningText }));
  }
}
