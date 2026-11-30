import type { AgentModelCatalog, AgentSetup } from '#shared/contracts/agent-models.ts';
import { setupModelsOf } from '../arena/lineup-core.ts';

interface SwitchModelState {
  isSwitching: boolean;
  errorText: string;
}

const AGENT_DEFAULT_MODEL_LABEL = "Agent's default";
export const SWITCH_MODEL_HINT = 'Switching restarts the agent on the model you pick and resumes its conversation. Your default for new sessions stays as it is.';

export const INITIAL_SWITCH_MODEL_STATE: SwitchModelState = { isSwitching: false, errorText: '' };
export const MODEL_SWITCH_STARTED: SwitchModelState = { isSwitching: true, errorText: '' };

export function modelSwitchRefused(errorText: string): SwitchModelState {
  return { isSwitching: false, errorText };
}

export function switchModelDisplayOf(state: SwitchModelState) {
  return {
    canSwitch: !state.isSwitching,
    statusText: state.isSwitching ? 'Restarting the agent on the new model.' : '',
    errorText: state.errorText,
  };
}

export function unlistedModelChoice(catalog: AgentModelCatalog, setup: AgentSetup): { label: string; value: string } | null {
  const isListed = setup.model !== null && setupModelsOf(catalog, setup).some((model) => model.id === setup.model);
  if (isListed) return null;
  return { label: `${setup.model ?? AGENT_DEFAULT_MODEL_LABEL} (current)`, value: setup.model ?? '' };
}
