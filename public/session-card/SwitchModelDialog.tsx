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
import type { ServerKey } from '../server-key-core.ts';
import {
  INITIAL_SWITCH_MODEL_STATE,
  MODEL_SWITCH_STARTED,
  SESSION_MOVE_STARTED,
  modelSwitchRefused,
  switchDialogCopyOf,
  switchModelDisplayOf,
  unlistedModelChoice,
} from './switch-model-core.ts';
import type { SwitchDeviceOption } from './switch-model-core.ts';

interface SwitchModelOptions {
  catalog: AgentModelCatalog;
  setup: AgentSetup;
  currentServer: ServerKey;
  devices: readonly SwitchDeviceOption[];
  isMidTurn: boolean;
  loadRecentModels: () => Promise<readonly string[]>;
  switchModel: (setup: AgentSetup) => Promise<string | null>;
  moveSession: (targetServer: ServerKey, setup: AgentSetup) => Promise<string | null>;
}

interface ModelPickFieldsProps {
  catalog: AgentModelCatalog;
  setup: AgentSetup;
  devices: readonly SwitchDeviceOption[];
  pickedServer: ServerKey;
  onDevicePick: (server: ServerKey) => void;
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
  const deviceChoices = createMemo(() => props.devices.map((device) => ({ value: device.server, label: device.label })));
  const pickModel = (modelId: string): void => props.changeSetup((current) => withModel(props.catalog, current, modelId));

  return (
    <div class="session-model-controls">
      <Show when={props.devices.length > 1}>
        <Select label="Device" options={deviceChoices()} value={props.pickedServer} onChange={props.onDevicePick} />
      </Show>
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
  const pickedServer = createSyncedSignal(props.currentServer);
  const display = () => switchModelDisplayOf(dialogState.read());
  const copy = () => switchDialogCopyOf(props.currentServer, pickedServer.read(), props.devices, props.isMidTurn);
  let isMounted = true;

  onSettled(() => () => { isMounted = false; });

  const confirmPicked = async (): Promise<void> => {
    const targetServer = pickedServer.peek();
    const isMoving = targetServer !== props.currentServer;
    dialogState.update(() => (isMoving ? SESSION_MOVE_STARTED : MODEL_SWITCH_STARTED));
    const refusalText = isMoving
      ? await props.moveSession(targetServer, pickedSetup.peek())
      : await props.switchModel(pickedSetup.peek());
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
      message={copy().message}
      confirmLabel={copy().confirmLabel}
      canConfirm={display().canSwitch}
      closeOnConfirm={false}
      defaultAction="cancel"
      onConfirm={() => { void confirmPicked(); }}
      onClose={() => props.onClose()}
    >
      <ModelPickFields
        catalog={props.catalog}
        setup={pickedSetup.read()}
        devices={props.devices}
        pickedServer={pickedServer.read()}
        onDevicePick={(server) => pickedServer.update(() => server)}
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
