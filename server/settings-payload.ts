import { cachedAgentResolvability, isBuiltInAgentId } from '../session/adapters/index.ts';
import type { CustomAgentDeclaration, CustomAgentSummaryRow, DeliveryFailure, TelegramDeliveryStatus } from '../shared/contracts/index.ts';
import { currentAgentModelCatalog, startAgentModelCatalog } from './agent-models/agent-models.ts';
import { resolvePackageBin } from './runtime-paths.ts';

interface SettingsPayloadOptions {
  configStore: {
    getSettings: () => Record<string, unknown>;
    config: { customAgents?: CustomAgentDeclaration[]; sessionSandbox?: boolean };
  };
  telegramDelivery?: TelegramDeliveryStatus | null;
  pushFailure?: DeliveryFailure | null;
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
  configStore, telegramDelivery = null, pushFailure = null,
}: SettingsPayloadOptions): Record<string, unknown> {
  return {
    ...configStore.getSettings(),
    serverPlatform: process.platform,
    sessionSandbox: configStore.config.sessionSandbox === true,
    saneYoloAvailable: !!resolvePackageBin('cc-safety-net', 'cc-safety-net'),
    customAgents: summarizeCustomAgents(configStore.config.customAgents ?? []),
    telegramDelivery,
    pushFailure,
    agentModels: currentAgentModelCatalog(),
  };
}

export { buildSettingsPayload, startAgentModelCatalog as startLiveSettingsSources };
