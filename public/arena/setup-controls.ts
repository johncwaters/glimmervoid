import type { AgentModelCatalog, AgentSetup } from '#shared/contracts/agent-models.ts';
import { select } from '../ui/select.ts';
import { el } from '../dom-helpers.ts';
import { agentLabel, agentsWithModels, defaultSetup, effortOf, effortsOf, modelsOf, withEffortChoice, withModel } from './lineup-core.ts';

interface SetupControlOptions {
  allowedAgents?: readonly string[] | null;
  showsAgent?: boolean;
}

export function buildSelect(choices: readonly { value: string; label: string }[], selected: string | null, onChange: (value: string) => void, ariaLabel: string): HTMLSelectElement {
  const { element } = select({ options: choices, value: selected, onChange, label: ariaLabel });
  element.classList.add('arena-select');
  return element;
}

export function setupControls(catalog: AgentModelCatalog, setup: AgentSetup, onChange: (next: AgentSetup) => void, { allowedAgents = null, showsAgent = true }: SetupControlOptions = {}): HTMLElement {
  const controls = el('div', 'arena-setup');
  if (showsAgent) {
    const agentChoices = agentsWithModels(catalog).filter((agent) => !allowedAgents || allowedAgents.includes(agent)).map((agent) => ({ value: agent, label: agentLabel(agent) }));
    controls.append(buildSelect(agentChoices, setup.agent, (agent) => onChange({ ...defaultSetup(catalog, agent), instructions: setup.instructions }), 'Agent'));
  }
  const modelChoices = modelsOf(catalog, setup.agent).map((model) => ({ value: model.id, label: model.label }));
  controls.append(buildSelect(modelChoices, setup.model, (modelId) => onChange(withModel(catalog, setup, modelId)), 'Model'));
  const efforts = effortsOf(catalog, setup);
  if (efforts.length > 0) controls.append(buildSelect(efforts.map((effort) => ({ value: effort, label: effort })), effortOf(setup), (effort) => onChange(withEffortChoice(setup, effort)), 'Effort'));
  return controls;
}
