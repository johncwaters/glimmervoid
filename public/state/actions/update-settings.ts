import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { requestWithStatus } from '../../action-status.ts';
import type { ActionStatus } from '../../action-status.ts';
import { defineAction } from '../define-action.ts';
import { TELEMETRY_DELETION_TIMEOUT_MS } from '../../settings/settings-view-core.ts';
import type { SettingsPayload } from '../../settings/settings-view-core.ts';
import settingsCollection from '../collections/settings.ts';
import { applyOptimisticSettingsPatch } from '../settings-core.ts';

interface UpdateSettingsInput {
  settings: SettingsPayload;
}

const updateSettingsAction = defineAction<UpdateSettingsInput>({
  type: 'update-settings',
  payload: ({ settings }) => ({ settings }),
  optimistic: ({ settings }, apply) => {
    apply(settingsCollection, (draft) => {
      applyOptimisticSettingsPatch(draft, settings);
    });
  },
  noticeSource: 'Settings',
  rollbackNotice: (error) => {
    const detail = error instanceof Error ? error.message : String(error);
    return `Could not save settings: ${detail}`;
  },
});

export default updateSettingsAction;

export function requestTelegramTest(status: ActionStatus): Promise<ServerMessage | null> {
  return requestWithStatus('telegram-test', {}, status, { busyText: 'Sending a test message to Telegram.' });
}

export function requestPushTest(endpoint: string, status: ActionStatus): Promise<ServerMessage | null> {
  return requestWithStatus('push-test', { endpoint }, status, { busyText: 'Sending a test notification.' });
}

export function requestTelemetryDeletion(status: ActionStatus): Promise<ServerMessage | null> {
  return requestWithStatus('request-telemetry-deletion', {}, status, { busyText: 'Sending the deletion request.', timeoutMs: TELEMETRY_DELETION_TIMEOUT_MS });
}
