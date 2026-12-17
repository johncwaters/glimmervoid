import type { DeliveryFailure, TelegramDeliveryStatus } from '../shared/contracts/index.ts';
import { currentAgentModelCatalog, startAgentModelCatalog } from './agent-models/agent-models.ts';
import { resolvePackageBin } from './runtime-paths.ts';

interface SettingsPayloadOptions {
  configStore: {
    getSettings: () => Record<string, unknown>;
    config: { sessionSandbox?: boolean };
  };
  telegramDelivery?: TelegramDeliveryStatus | null;
  pushFailure?: DeliveryFailure | null;
}

function buildSettingsPayload({
  configStore, telegramDelivery = null, pushFailure = null,
}: SettingsPayloadOptions): Record<string, unknown> {
  return {
    ...configStore.getSettings(),
    serverPlatform: process.platform,
    sessionSandbox: configStore.config.sessionSandbox === true,
    saneYoloAvailable: !!resolvePackageBin('cc-safety-net', 'cc-safety-net'),
    telegramDelivery,
    pushFailure,
    agentModels: currentAgentModelCatalog(),
  };
}

export { buildSettingsPayload, startAgentModelCatalog as startLiveSettingsSources };
