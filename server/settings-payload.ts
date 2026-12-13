import { cachedAgentResolvability, isBuiltInAgentId } from '../session/adapters/index.ts';
import type { CustomAgentDeclaration, CustomAgentSummaryRow, DeliveryFailure, TelegramDeliveryStatus } from '../shared/contracts/index.ts';
import type { TeamReviewEnvironment } from '../shared/contracts/team-review-environment.ts';
import type { TeamReviewSettingsSource } from './github/core/team-review-core.ts';
import { currentTeamReviewEnvironment } from './github/team-review-environment.ts';
import { currentAgentModelCatalog, startAgentModelCatalog } from './agent-models/agent-models.ts';
import type { AgentModelCatalog } from '../shared/contracts/agent-models.ts';
import { resolvePackageBin } from './runtime-paths.ts';

interface SettingsPayloadOptions {
  configStore: {
    getSettings: () => Record<string, unknown>;
    config: { customAgents?: CustomAgentDeclaration[]; sessionSandbox?: boolean } & Partial<TeamReviewSettingsSource>;
  };
  telegramDelivery?: TelegramDeliveryStatus | null;
  pushFailure?: DeliveryFailure | null;
  readTeamReviewEnvironment?: () => TeamReviewEnvironment;
  readAgentModels?: () => AgentModelCatalog;
}

function summarizeCustomAgents(declarations: readonly CustomAgentDeclaration[]): CustomAgentSummaryRow[] {
  return declarations.map((declaration) => {
    const isShadowedByBuiltIn = isBuiltInAgentId(declaration.id);
    return {
      id: declaration.id,
      label: declaration.label,
      command: declaration.command,
      args: [...declaration.args],
      resolvable: isShadowedByBuiltIn ? null : cachedAgentResolvability(declaration.id).resolvable,
      isShadowedByBuiltIn,
    };
  });
}

function buildSettingsPayload({
  configStore, telegramDelivery = null, pushFailure = null, readTeamReviewEnvironment = currentTeamReviewEnvironment, readAgentModels = currentAgentModelCatalog,
}: SettingsPayloadOptions): Record<string, unknown> {
  return {
    ...configStore.getSettings(),
    serverPlatform: process.platform,
    sessionSandbox: configStore.config.sessionSandbox === true,
    saneYoloAvailable: !!resolvePackageBin('cc-safety-net', 'cc-safety-net'),
    customAgents: summarizeCustomAgents(configStore.config.customAgents ?? []),
    telegramDelivery,
    pushFailure,
    teamReviewEnvironment: readTeamReviewEnvironment(),
    agentModels: readAgentModels(),
  };
}

export { buildSettingsPayload, startAgentModelCatalog as startLiveSettingsSources };
