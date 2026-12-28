import { CATALOG_AGENT_IDS, EFFORT_OPTION_ID } from '#shared/contracts/agent-models.ts';
import type { AgentModelCatalog, AgentSetup, CatalogModel } from '#shared/contracts/agent-models.ts';

export function modelsOf(catalog: AgentModelCatalog, agent: string): CatalogModel[] {
  return catalog.agents.find((agentModels) => agentModels.agent === agent)?.models ?? [];
}

const LONG_MODEL_LIST_MIN = 26;

export function isLongModelList(models: readonly CatalogModel[]): boolean {
  return models.length >= LONG_MODEL_LIST_MIN;
}

export function withTypedModel(setup: AgentSetup, typedModel: string): AgentSetup {
  const model = typedModel.trim();
  return { ...setup, model: model === '' ? null : model };
}

export function agentsWithModels(catalog: AgentModelCatalog): string[] {
  return CATALOG_AGENT_IDS.filter((agent) => modelsOf(catalog, agent).length > 0);
}

export function effortsOf(catalog: AgentModelCatalog, setup: AgentSetup): string[] {
  const model = modelsOf(catalog, setup.agent).find((candidate) => candidate.id === setup.model);
  return model?.options.find((option) => option.id === EFFORT_OPTION_ID)?.choices ?? [];
}

export function effortOf(setup: AgentSetup): string | null {
  return setup.options.find((option) => option.id === EFFORT_OPTION_ID)?.value ?? null;
}

function withEffort(setup: AgentSetup, effort: string | null): AgentSetup {
  const otherOptions = setup.options.filter((option) => option.id !== EFFORT_OPTION_ID);
  return { ...setup, options: effort === null ? otherOptions : [...otherOptions, { id: EFFORT_OPTION_ID, value: effort }] };
}

export function defaultSetup(catalog: AgentModelCatalog, agent: string): AgentSetup {
  const models = modelsOf(catalog, agent);
  const model = models.find((candidate) => candidate.isDefault) ?? (isLongModelList(models) ? null : models[0] ?? null);
  const effort = model?.options.find((option) => option.id === EFFORT_OPTION_ID)?.defaultChoice ?? null;
  return withEffort({ agent, model: model?.id ?? null, options: [], instructions: '' }, effort);
}

export function configuredSetup(catalog: AgentModelCatalog, agent: string): AgentSetup | null {
  const configured = catalog.agents.find((agentModels) => agentModels.agent === agent)?.configuredDefault ?? null;
  if (configured === null || configured.model === null) return null;
  const base = withModel(catalog, { agent, model: configured.model, options: [], instructions: '' }, configured.model);
  return configured.effort === null ? base : withEffort(base, configured.effort);
}

export function withModel(catalog: AgentModelCatalog, setup: AgentSetup, modelId: string): AgentSetup {
  const efforts = effortsOf(catalog, { ...setup, model: modelId });
  const currentEffort = effortOf(setup);
  const model = modelsOf(catalog, setup.agent).find((candidate) => candidate.id === modelId);
  const keptEffort = currentEffort !== null && efforts.includes(currentEffort) ? currentEffort : model?.options.find((option) => option.id === EFFORT_OPTION_ID)?.defaultChoice ?? null;
  return withEffort({ agent: setup.agent, model: modelId, options: setup.options, instructions: setup.instructions }, keptEffort);
}

export function withEffortChoice(setup: AgentSetup, effort: string | null): AgentSetup {
  return withEffort(setup, effort);
}
