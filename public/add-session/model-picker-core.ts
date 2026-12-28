import { EFFORT_OPTION_ID } from '#shared/contracts/agent-models.ts';
import type { AgentModelCatalog, AgentSetup, CatalogModel } from '#shared/contracts/agent-models.ts';
import {
  effortOf,
  effortsOf,
  isLongModelList,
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

const SHORT_VIEW_ROWS = 5;
const NEWEST_VERSION_FIRST = new Intl.Collator('en', { numeric: true });

function matchRankOf(modelId: string, query: string): number {
  const nameWithoutMaker = modelId.slice(modelId.indexOf('/') + 1);
  if (modelId === query || nameWithoutMaker === query) return 0;
  return modelId.startsWith(query) || nameWithoutMaker.startsWith(query) ? 1 : 2;
}

function bestMatchesOf(models: readonly CatalogModel[], query: string): { best: CatalogModel[]; matchCount: number } {
  const needle = query.trim().toLowerCase();
  const words = needle.split(/\s+/);
  const best: CatalogModel[] = [];
  let matchCount = 0;
  for (const model of models) {
    const id = model.id.toLowerCase();
    if (!words.every((word) => id.includes(word) || model.label.toLowerCase().includes(word))) continue;
    matchCount += 1;
    const isBetterThan = (kept: CatalogModel) => {
      const keptId = kept.id.toLowerCase();
      return (matchRankOf(id, needle) - matchRankOf(keptId, needle) || NEWEST_VERSION_FIRST.compare(keptId, id)) < 0;
    };
    const place = best.findIndex(isBetterThan);
    best.splice(place === -1 ? best.length : place, 0, model);
    best.length = Math.min(best.length, SHORT_VIEW_ROWS);
  }
  return { best, matchCount };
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

function modelOptionOf(model: Pick<CatalogModel, 'id' | 'label'>): ModelPickerOption {
  return { kind: 'model', key: `native:${model.id}`, label: model.label, meta: model.label !== model.id ? model.id : null, modelId: model.id };
}

function listedOrTypedOptionOf(models: readonly CatalogModel[], modelId: string): ModelPickerOption {
  return modelOptionOf(models.find((model) => model.id === modelId) ?? { id: modelId, label: modelId });
}

function typedOptionsOf(catalog: AgentModelCatalog, agent: string, query: string): ModelPickerOption[] {
  const typed = typedModelIdOf(catalog, agent, query);
  if (typed === null) return [];
  return [{ kind: 'typed', key: `Use "${typed}" as typed`, label: `Use "${typed}" as typed`, modelId: typed }];
}

function matchCountText(matchCount: number): string {
  if (matchCount === 0) return 'No matches';
  if (matchCount > SHORT_VIEW_ROWS) return `${SHORT_VIEW_ROWS} of ${matchCount} matches`;
  return matchCount === 1 ? '1 match' : `${matchCount} matches`;
}

function shortViewOf(models: readonly CatalogModel[], pickedModelId: string | null, query: string, recentModelIds: readonly string[]): { statusText: string; options: ModelPickerOption[] } {
  if (query.trim() !== '') {
    const { best, matchCount } = bestMatchesOf(models, query);
    return { statusText: matchCountText(matchCount), options: best.map(modelOptionOf) };
  }
  const isPickedRecent = pickedModelId === null || recentModelIds.includes(pickedModelId);
  const shownIds = (isPickedRecent ? recentModelIds : [pickedModelId, ...recentModelIds]).slice(0, SHORT_VIEW_ROWS);
  return {
    statusText: shownIds.length === 0 ? `Type to find one of ${models.length} models` : 'Recent',
    options: shownIds.map((modelId) => listedOrTypedOptionOf(models, modelId)),
  };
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

export interface ModelListView {
  readonly statusText: string | null;
  readonly sections: readonly ModelPickerSection[];
  readonly picked: ModelPickerOption | null;
}

export function modelListViewOf(catalog: AgentModelCatalog, setup: AgentSetup, query: string, recentModelIds: readonly string[]): ModelListView {
  const models = modelsOf(catalog, setup.agent);
  const { statusText, options: modelOptions } = isLongModelList(models)
    ? shortViewOf(models, setup.model, query, recentModelIds)
    : { statusText: null, options: models.filter((model) => matchesModelSearch(model, query)).map(modelOptionOf) };
  const options = [...modelOptions, ...typedOptionsOf(catalog, setup.agent, query)];
  return {
    statusText,
    sections: options.length === 0 ? [] : [{ key: 'section:models', label: null, options }],
    picked: setup.model === null ? null : listedOrTypedOptionOf(models, setup.model),
  };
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
