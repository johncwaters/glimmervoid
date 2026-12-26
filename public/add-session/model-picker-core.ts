import { EFFORT_OPTION_ID } from '#shared/contracts/agent-models.ts';
import type { AgentModelCatalog, AgentSetup, CatalogModel } from '#shared/contracts/agent-models.ts';
import type { ModelBurnRate } from '#shared/contracts/usage-report.ts';
import {
  effortOf,
  effortsOf,
  modelsOf,
  withEffortChoice,
  withModel,
  withTypedModel,
} from '../agent-setup-core.ts';

type ModelPickerRow =
  | {
    readonly kind: 'model';
    readonly key: string;
    readonly label: string;
    readonly meta: string | null;
    readonly isPicked: boolean;
    readonly modelId: string;
  }
  | {
    readonly kind: 'typed';
    readonly key: string;
    readonly label: string;
    readonly modelId: string;
  }
  | {
    readonly kind: 'back';
    readonly key: string;
    readonly label: string;
  }
  | {
    readonly kind: 'effort';
    readonly key: string;
    readonly label: string;
    readonly isPicked: boolean;
    readonly effort: string | null;
  };

type ModelFindKeydownDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'pick-listed' | 'pick-typed'; readonly modelId: string };

export function modelLabelOf(catalog: AgentModelCatalog, setup: AgentSetup): string {
  const model = modelsOf(catalog, setup.agent).find((candidate) => candidate.id === setup.model);
  return model?.label ?? setup.model ?? 'its default model';
}

export function hasModelEfforts(catalog: AgentModelCatalog, setup: AgentSetup): boolean {
  return effortsOf(catalog, setup).length > 0;
}

export function setupAfterModelPick(catalog: AgentModelCatalog, current: AgentSetup, modelId: string): AgentSetup {
  return withModel(catalog, current, modelId);
}

export function setupAfterTypedPick(current: AgentSetup, modelId: string): AgentSetup {
  return withEffortChoice(withTypedModel(current, modelId), null);
}

function matchesModelSearch(model: CatalogModel, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return needle === '' || model.label.toLowerCase().includes(needle) || model.id.toLowerCase().includes(needle);
}

function visibleModelsOf(catalog: AgentModelCatalog, agent: string, query: string): CatalogModel[] {
  return modelsOf(catalog, agent).filter((model) => matchesModelSearch(model, query));
}

function typedModelIdOf(catalog: AgentModelCatalog, agent: string, query: string): string | null {
  const typed = query.trim();
  const isListed = modelsOf(catalog, agent).some((model) => model.id === typed);
  return typed === '' || isListed ? null : typed;
}

function agentDefaultEffort(catalog: AgentModelCatalog, setup: AgentSetup): string | null {
  const configured = catalog.agents.find((agentModels) => agentModels.agent === setup.agent)?.configuredDefault?.effort ?? null;
  if (configured !== null && effortsOf(catalog, setup).includes(configured)) return configured;
  const model = modelsOf(catalog, setup.agent).find((candidate) => candidate.id === setup.model);
  return model?.options.find((option) => option.id === EFFORT_OPTION_ID)?.defaultChoice ?? null;
}

export function formatBurnRateLabel(rate: ModelBurnRate | null | undefined): string | null {
  if (!rate || !Number.isFinite(rate.usdPerHour) || rate.usdPerHour <= 0) return null;
  const formatted = `~$${rate.usdPerHour.toFixed(2)}/hr`;
  return rate.basis === 'rate-card' ? `${formatted} (est.)` : formatted;
}

function modelListRowsOf(
  catalog: AgentModelCatalog,
  agent: string,
  setup: AgentSetup,
  query: string,
): ModelPickerRow[] {
  const modelRows = visibleModelsOf(catalog, agent, query).map((model): ModelPickerRow => ({
    kind: 'model',
    key: `native:${model.id}`,
    label: model.label,
    meta: model.label !== model.id ? model.id : null,
    isPicked: model.id === setup.model,
    modelId: model.id,
  }));
  const typed = typedModelIdOf(catalog, agent, query);
  if (typed === null) return modelRows;
  return [...modelRows, { kind: 'typed', key: `Use "${typed}" as typed`, label: `Use "${typed}" as typed`, modelId: typed }];
}

const ALL_MODELS_BACK_ROW = { kind: 'back', key: 'back:All models', label: 'All models' } as const satisfies ModelPickerRow;

function effortListRowsOf(catalog: AgentModelCatalog, setup: AgentSetup): ModelPickerRow[] {
  const defaultEffort = agentDefaultEffort(catalog, setup);
  const defaultRow: ModelPickerRow = {
    kind: 'effort',
    key: 'default',
    label: defaultEffort === null ? 'Default' : `Default (${defaultEffort})`,
    isPicked: effortOf(setup) === null,
    effort: null,
  };
  const effortRows: ModelPickerRow[] = effortsOf(catalog, setup).map((effort) => ({
    kind: 'effort',
    key: effort,
    label: effort,
    isPicked: effortOf(setup) === effort,
    effort,
  }));
  return [ALL_MODELS_BACK_ROW, defaultRow, ...effortRows];
}

export type ModelPickerOption = Extract<ModelPickerRow, { kind: 'model' | 'typed' }>;
export type ModelPickerEffortOption = Extract<ModelPickerRow, { kind: 'effort' }>;

interface ModelPickerSection {
  readonly key: string;
  readonly label: string | null;
  readonly options: readonly ModelPickerOption[];
}

export function modelPickerSectionsOf(catalog: AgentModelCatalog, agent: string, setup: AgentSetup, query: string): ModelPickerSection[] {
  const options = modelListRowsOf(catalog, agent, setup, query).filter((row): row is ModelPickerOption => row.kind === 'model' || row.kind === 'typed');
  return options.length === 0 ? [] : [{ key: 'section:models', label: null, options }];
}

export function pickedModelOptionOf(catalog: AgentModelCatalog, agent: string, setup: AgentSetup): ModelPickerOption | null {
  const unfilteredRows = modelListRowsOf(catalog, agent, setup, '');
  return unfilteredRows.find((row): row is ModelPickerOption => row.kind === 'model' && row.isPicked) ?? null;
}

export function effortPickerOptionsOf(catalog: AgentModelCatalog, setup: AgentSetup): { backRow: typeof ALL_MODELS_BACK_ROW; options: ModelPickerEffortOption[]; pickedKeys: string[] } {
  const options = effortListRowsOf(catalog, setup).filter((row): row is ModelPickerEffortOption => row.kind === 'effort');
  return {
    backRow: ALL_MODELS_BACK_ROW,
    options,
    pickedKeys: options.filter((option) => option.isPicked).map((option) => option.key),
  };
}

export function modelOptionClassOf(option: ModelPickerOption): string {
  return option.kind === 'typed' ? 'add-session-row add-session-row-choice' : 'add-session-row';
}

export function firstModelPickOf(catalog: AgentModelCatalog, agent: string, query: string): ModelFindKeydownDecision {
  const [firstModel] = visibleModelsOf(catalog, agent, query);
  if (firstModel) return { kind: 'pick-listed', modelId: firstModel.id };
  const typed = typedModelIdOf(catalog, agent, query);
  if (typed === null) return { kind: 'none' };
  return { kind: 'pick-typed', modelId: typed };
}
