import type { SettingsPayload } from './settings-view-core.ts';

const SECRET_PRESENCE_SUFFIX = 'Configured';
const LEAD_READOUT_SETTING_IDS = new Set(['agent-accounts', 'update-actions']);

function readNested(source: unknown, dottedPath: string): unknown {
  let current: unknown = source;
  for (const segment of dottedPath.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function isSecretConfigured(payload: SettingsPayload, secretPath: string): boolean {
  const sources = payload.secretSources;
  if (sources && typeof sources === 'object' && typeof (sources as Record<string, unknown>)[secretPath] === 'string') return true;
  return readNested(payload, `${secretPath}${SECRET_PRESENCE_SUFFIX}`) === true;
}

export function isLeadReadoutSetting(settingId: string): boolean {
  return LEAD_READOUT_SETTING_IDS.has(settingId);
}

export function isTelegramConfigured(payload: SettingsPayload): boolean {
  const chatId = readNested(payload, 'telegram.chatId');
  return isSecretConfigured(payload, 'telegram.botToken') && typeof chatId === 'string' && chatId.trim() !== '';
}

export function isSlackConfigured(payload: SettingsPayload): boolean {
  return isSecretConfigured(payload, 'slack.webhookUrl');
}

export function isPosthogEnabled(payload: SettingsPayload): boolean {
  return readNested(payload, 'posthog.enabled') === true;
}

export function posthogStatusTagsOf(payload: SettingsPayload): {
  monitoring: { text: string; tone: 'accent' | 'warning' };
  watcher: { text: string; tone: 'accent' | 'muted' };
} {
  const hasApiKey = isSecretConfigured(payload, 'posthog.apiKey');
  const hasReadKey = isSecretConfigured(payload, 'posthog.readApiKey');
  return {
    monitoring: hasApiKey ? { text: 'API key saved', tone: 'accent' } : { text: 'No API key', tone: 'warning' },
    watcher: hasReadKey ? { text: 'Watcher key saved', tone: 'accent' } : { text: 'Polling on timer', tone: 'muted' },
  };
}
