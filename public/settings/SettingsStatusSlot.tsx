import type { SettingsSetting } from '#shared/settings/registry.ts';
import { el } from '../dom-helpers.ts';
import { createNotificationPermissionControl } from '../notifications.ts';
import { VaultConnection } from '../secrets/VaultConnection.tsx';
import { mountIsland } from '../ui/island.ts';
import { SettingsPushDelivery } from './SettingsPushDelivery.tsx';
import { SettingsReadoutLines } from './SettingsReadoutLines.tsx';
import { SettingsTelegramDelivery } from './SettingsTelegramDelivery.tsx';
import { SettingsTelemetryData } from './SettingsTelemetryData.tsx';
import { readUsageStatusLines } from './settings-panel-bridge.ts';
import { refreshRowOrPage } from './settings-panel-navigation.ts';
import { settingsPayload } from './settings-panel-state.ts';
import { statusSlotKindOf } from './settings-view-core.ts';

function mountedSlot(className: string, render: () => ReturnType<typeof SettingsTelemetryData>): HTMLElement {
  const host = el('div', className);
  mountIsland(host, render);
  return host;
}

function notificationPermissionSlot(setting: SettingsSetting): HTMLElement | null {
  const permissionControl = createNotificationPermissionControl(() => refreshRowOrPage(setting, { force: true }));
  if (permissionControl.element.hidden) return null;
  permissionControl.element.classList.add('settings-view-status-slot');
  return permissionControl.element;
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
    case 'vault-connection':
      return mountedSlot('settings-view-status-slot settings-vault-connection', () => VaultConnection());
    case 'secret-env':
      return el('div', 'settings-view-warning settings-view-status-slot', slot.envWarningText);
  }
}
