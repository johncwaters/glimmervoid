import { Show, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { AgentModelCatalog, AgentSetup } from '#shared/contracts/agent-models.ts';
import { ModelFindList } from '../add-session/ModelFindList.tsx';
import { modelListViewOf } from '../add-session/model-picker-core.ts';
import { effortOf, effortsOf, isLongModelList, modelsOf, withEffortChoice, withModel } from '../agent-setup-core.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Select } from '../ui/Select.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { INITIAL_SWITCH_MODEL_STATE, MODEL_SWITCH_STARTED, SWITCH_MODEL_HINT, modelSwitchRefused, switchModelDisplayOf, unlistedModelChoice } from './switch-model-core.ts';

interface SwitchModelOptions {
  catalog: AgentModelCatalog;
  setup: AgentSetup;
  loadRecentModels: () => Promise<readonly string[]>;
  switchModel: (setup: AgentSetup) => Promise<string | null>;
}

interface ModelPickFieldsProps {
  catalog: AgentModelCatalog;
  setup: AgentSetup;
  loadRecentModels: () => Promise<readonly string[]>;
  changeSetup: (change: (setup: AgentSetup) => AgentSetup) => void;
}

function LongModelField(props: ModelPickFieldsProps & { onModelPick: (modelId: string) => void }): JSX.Element {
  const query = createSyncedSignal('');
  const recentModelIds = createSyncedSignal<readonly string[]>([]);
  const modelList = createMemo(() => modelListViewOf(props.catalog, props.setup, query.read(), recentModelIds.read()));
  let isMounted = true;

  const showRecentModels = async (): Promise<void> => {
    const recent = await props.loadRecentModels();
    if (isMounted) recentModelIds.update(() => recent);
  };

  onSettled(() => {
    showRecentModels().catch((error: unknown) => console.warn('[change-model] the recent models could not be shown', error));
    return () => { isMounted = false; };
  });

  const pickModel = (modelId: string): void => {
    props.onModelPick(modelId);
    query.update(() => '');
  };

  const pickFirstMatch = (event: KeyboardEvent, hasHighlightedOption: boolean): void => {
    const firstOption = modelList().sections[0]?.options[0];
    if (event.key !== 'Enter' || event.isComposing || hasHighlightedOption || query.peek().trim() === '' || !firstOption) return;
    event.preventDefault();
    pickModel(firstOption.modelId);
  };

  return (
    <div class="session-model-find">
      <ModelFindList
        title={null}
        placeholder="Find or type a model"
        listLabel="Model"
        view={modelList()}
        query={query.read()}
        onQueryChange={(typed) => query.update(() => typed)}
        onPick={(option) => pickModel(option.modelId)}
        onInputKeyDown={pickFirstMatch}
      />
    </div>
  );
}

function ModelPickFields(props: ModelPickFieldsProps): JSX.Element {
  const hasLongList = isLongModelList(modelsOf(props.catalog, props.setup.agent));
  const modelChoices = createMemo(() => {
    const unlistedModel = unlistedModelChoice(props.catalog, props.setup);
    const listedModels = modelsOf(props.catalog, props.setup.agent).map((model) => ({ value: model.id, label: model.label }));
    return unlistedModel ? [unlistedModel, ...listedModels] : listedModels;
  });
  const effortChoices = createMemo(() => effortsOf(props.catalog, props.setup).map((effort) => ({ value: effort, label: effort })));
  const pickModel = (modelId: string): void => props.changeSetup((current) => withModel(props.catalog, current, modelId));

  return (
    <div class="session-model-controls">
      <Show
        when={hasLongList}
        fallback={<Select label="Model" options={modelChoices()} value={props.setup.model} onChange={pickModel} />}
      >
        <LongModelField {...props} onModelPick={pickModel} />
      </Show>
      <Show when={hasLongList || effortChoices().length > 0}>
        <Select
          label="Effort"
          disabled={effortChoices().length === 0}
          options={effortChoices()}
          value={effortOf(props.setup)}
          onChange={(effort) => props.changeSetup((current) => withEffortChoice(current, effort))}
        />
      </Show>
    </div>
  );
}

function SwitchModelDialog(props: SwitchModelOptions & { onClose: () => void }): JSX.Element {
  const dialogState = createSyncedSignal(INITIAL_SWITCH_MODEL_STATE);
  const pickedSetup = createSyncedSignal(props.setup);
  const display = () => switchModelDisplayOf(dialogState.read());
  let isMounted = true;

  onSettled(() => () => { isMounted = false; });

  const switchToPicked = async (): Promise<void> => {
    dialogState.update(() => MODEL_SWITCH_STARTED);
    const refusalText = await props.switchModel(pickedSetup.peek());
    if (!isMounted) return;
    if (refusalText === null) {
      props.onClose();
      return;
    }
    dialogState.update(() => modelSwitchRefused(refusalText));
  };

  return (
    <Dialog
      title="Change model"
      message={SWITCH_MODEL_HINT}
      confirmLabel="Switch"
      canConfirm={display().canSwitch}
      closeOnConfirm={false}
      defaultAction="cancel"
      onConfirm={() => { void switchToPicked(); }}
      onClose={() => props.onClose()}
    >
      <ModelPickFields
        catalog={props.catalog}
        setup={pickedSetup.read()}
        loadRecentModels={props.loadRecentModels}
        changeSetup={pickedSetup.update}
      />
      <div class="session-model-status">
        <div class="dialog-hint" role="status">{display().statusText}</div>
        <ErrorLine text={display().errorText} />
      </div>
    </Dialog>
  );
}

export function showSwitchModelDialog(options: SwitchModelOptions): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let disposeIsland = (): void => {};
  const close = (): void => {
    disposeIsland();
    host.remove();
  };
  disposeIsland = mountIsland(host, () => SwitchModelDialog({ ...options, onClose: close }));
}
