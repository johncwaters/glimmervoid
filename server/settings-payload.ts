import type { DeliveryFailure, TelegramDeliveryStatus } from '../shared/contracts/index.ts';
import type { TeamReviewEnvironment } from '../shared/contracts/team-review-environment.ts';
import type { TeamReviewSettingsSource } from './github/core/team-review-core.ts';
import { currentTeamReviewEnvironment } from './github/team-review-environment.ts';
import { currentAgentModelCatalog, startAgentModelCatalog } from './agent-models/agent-models.ts';
import { resolvePackageBin } from './runtime-paths.ts';

interface SettingsPayloadOptions {
  configStore: {
    getSettings: () => Record<string, unknown>;
    config: { sessionSandbox?: boolean } & Partial<TeamReviewSettingsSource>;
  };
  telegramDelivery?: TelegramDeliveryStatus | null;
  pushFailure?: DeliveryFailure | null;
  readTeamReviewEnvironment?: () => TeamReviewEnvironment;
}

function buildSettingsPayload({
  configStore, telegramDelivery = null, pushFailure = null, readTeamReviewEnvironment = currentTeamReviewEnvironment,
}: SettingsPayloadOptions): Record<string, unknown> {
  return {
    ...configStore.getSettings(),
    serverPlatform: process.platform,
    sessionSandbox: configStore.config.sessionSandbox === true,
    saneYoloAvailable: !!resolvePackageBin('cc-safety-net', 'cc-safety-net'),
    telegramDelivery,
    pushFailure,
    teamReviewEnvironment: readTeamReviewEnvironment(),
    agentModels: currentAgentModelCatalog(),
  };
}

export { buildSettingsPayload, startAgentModelCatalog as startLiveSettingsSources };
