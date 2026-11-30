import { EFFORT_OPTION_ID } from '#shared/contracts/agent-models.ts';
import type { AgentModelCatalog, AgentSetup, CatalogModel } from '#shared/contracts/agent-models.ts';
import {
  effortOf,
  effortsOf,
  modelsOf,
  withEffortChoice,
  withModel,
  withTypedModel,
} from '../arena/lineup-core.ts';

type ModelPickerStep = 'models' | 'effort';

interface OpenModelPickerState {
  readonly isOpen: true;
  readonly catalog: AgentModelCatalog;
  readonly runningSetup: AgentSetup;
  readonly pendingSetup: AgentSetup;
  readonly step: ModelPickerStep;
  readonly query: string;
}

type ModelPickerState = { readonly isOpen: false } | OpenModelPickerState;

export const CLOSED_MODEL_PICKER_STATE: ModelPickerState = { isOpen: false };

interface ModelPickerDisplay {
  readonly modelLabel: string;
  readonly effortLabel: string;
  readonly showsEffort: boolean;
  readonly slot: 'model' | 'effort';
  readonly slotTitle: string;
  readonly isModelExpanded: 'true' | 'false';
  readonly isEffortExpanded: 'true' | 'false';
}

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

type ModelPickerActionResult =
  | { readonly outcome: 'step-effort'; readonly state: OpenModelPickerState; readonly switchSetup: null }
  | { readonly outcome: 'commit'; readonly state: ModelPickerState; readonly switchSetup: AgentSetup | null };

type ModelFindKeydownDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'pick-listed' | 'pick-typed'; readonly modelId: string };

type ModelPickerPanelKeydownDecision =
  | { readonly kind: 'close-with-focus' | 'none' }
  | { readonly kind: 'focus'; readonly focusIndex: number };

interface PanelKeydown {
  readonly key: string;
  readonly isShiftHeld: boolean;
  readonly focusIndex: number;
  readonly focusableCount: number;
}

function isSameAgentSetup(left: AgentSetup, right: AgentSetup): boolean {
  return left.model === right.model && effortOf(left) === effortOf(right);
}

export function openModelPickerState(catalog: AgentModelCatalog, setup: AgentSetup): OpenModelPickerState {
  return {
    isOpen: true,
    catalog,
    runningSetup: setup,
    pendingSetup: setup,
    step: 'models',
    query: '',
  };
}

export function applyModelPickerQuery(state: OpenModelPickerState, query: string): OpenModelPickerState {
  if (state.query === query) return state;
  return { ...state, query };
}

export function selectModelPickerStep(
  state: OpenModelPickerState,
  step: ModelPickerStep,
): { readonly state: OpenModelPickerState; readonly focusTarget: 'find' | 'selected-effort' } {
  return {
    state: step === 'models' ? { ...state, step, query: '' } : { ...state, step },
    focusTarget: step === 'models' ? 'find' : 'selected-effort',
  };
}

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

export function modelPickerDisplayOf(state: OpenModelPickerState): ModelPickerDisplay {
  const modelLabel = modelLabelOf(state.catalog, state.pendingSetup);
  const effort = effortOf(state.pendingSetup);
  const showsEffort = hasModelEfforts(state.catalog, state.pendingSetup);
  return {
    modelLabel,
    effortLabel: effort ?? 'default',
    showsEffort,
    slot: state.step === 'models' ? 'model' : 'effort',
    slotTitle: state.step === 'models' ? 'Models' : `${modelLabel} effort`,
    isModelExpanded: state.step === 'models' ? 'true' : 'false',
    isEffortExpanded: state.step === 'effort' ? 'true' : 'false',
  };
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

export function pickModelOption(state: OpenModelPickerState, option: ModelPickerOption): ModelPickerActionResult {
  if (option.kind === 'typed') return pickTypedModel(state, option.modelId);
  return pickListedModel(state, option.modelId);
}


function commitModelSetup(runningSetup: AgentSetup, nextSetup: AgentSetup): ModelPickerActionResult {
  return {
    outcome: 'commit',
    state: CLOSED_MODEL_PICKER_STATE,
    switchSetup: isSameAgentSetup(nextSetup, runningSetup) ? null : nextSetup,
  };
}

export function pickListedModel(
  state: OpenModelPickerState,
  modelId: string,
): ModelPickerActionResult {
  const nextSetup = setupAfterModelPick(state.catalog, state.pendingSetup, modelId);
  if (!hasModelEfforts(state.catalog, nextSetup)) {
    return commitModelSetup(state.runningSetup, nextSetup);
  }
  return {
    outcome: 'step-effort',
    state: { ...state, pendingSetup: nextSetup, step: 'effort' },
    switchSetup: null,
  };
}

export function pickTypedModel(
  state: OpenModelPickerState,
  modelId: string,
): ModelPickerActionResult {
  const nextSetup = setupAfterTypedPick(state.pendingSetup, modelId);
  return commitModelSetup(state.runningSetup, nextSetup);
}

export function pickEffortChoice(state: OpenModelPickerState, effort: string | null): ModelPickerActionResult {
  const nextSetup = withEffortChoice(state.pendingSetup, effort);
  return commitModelSetup(state.runningSetup, nextSetup);
}

export function firstModelPickOf(catalog: AgentModelCatalog, agent: string, query: string): ModelFindKeydownDecision {
  const [firstModel] = visibleModelsOf(catalog, agent, query);
  if (firstModel) return { kind: 'pick-listed', modelId: firstModel.id };
  const typed = typedModelIdOf(catalog, agent, query);
  if (typed === null) return { kind: 'none' };
  return { kind: 'pick-typed', modelId: typed };
}

export function decideModelFindKeydown(state: OpenModelPickerState, key: string, hasHighlightedOption: boolean): ModelFindKeydownDecision {
  if (key !== 'Enter' || hasHighlightedOption) return { kind: 'none' };
  return firstModelPickOf(state.catalog, state.pendingSetup.agent, state.query);
}

export function decideModelPickerPanelKeydown(keydown: PanelKeydown): ModelPickerPanelKeydownDecision {
  if (keydown.key === 'Escape') return { kind: 'close-with-focus' };
  if (keydown.key !== 'Tab' || keydown.focusableCount === 0) return { kind: 'none' };
  const lastIndex = keydown.focusableCount - 1;
  if (keydown.isShiftHeld) return keydown.focusIndex <= 0 ? { kind: 'focus', focusIndex: lastIndex } : { kind: 'none' };
  return keydown.focusIndex >= lastIndex || keydown.focusIndex < 0 ? { kind: 'focus', focusIndex: 0 } : { kind: 'none' };
}
