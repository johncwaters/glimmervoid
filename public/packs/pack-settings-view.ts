import type { PackSettingsView } from '#shared/contracts/control/pack-messages.ts';
import { DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from '../action-status.ts';
import { sendControlRequest } from '../control-ws.ts';

export type SettingsReply = { ok: true; settings: PackSettingsView } | { ok: false; error: string };
export type SettingsRequest = (type: 'pack-settings-get' | 'pack-settings-save', payload: Record<string, unknown>) => Promise<SettingsReply>;

const SETTINGS_SENDERS: { readonly [Type in Parameters<SettingsRequest>[0]]: (payload: Record<string, unknown>) => ReturnType<typeof sendControlRequest> } = {
  'pack-settings-get': (payload) => sendControlRequest('pack-settings-get', payload, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS }),
  'pack-settings-save': (payload) => sendControlRequest('pack-settings-save', payload, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS }),
};

export async function requestSettings(type: 'pack-settings-get' | 'pack-settings-save', payload: Record<string, unknown>): Promise<SettingsReply> {
  try {
    const response = await SETTINGS_SENDERS[type](payload);
    if (response.type !== 'pack-settings-result') return { ok: false, error: 'Unexpected pack settings reply.' };
    if (!response.ok || response.settings === undefined) return { ok: false, error: response.error ?? 'Could not read the pack settings.' };
    return { ok: true, settings: response.settings };
  } catch (error) {
    return { ok: false, error: requestFailureText(error, DEFAULT_REPLY_TIMEOUT_MS) };
  }
}
