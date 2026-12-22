import { Show, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { AgentModelCatalog, AgentSetup } from '#shared/contracts/agent-models.ts';
import { effortOf, effortsOf, modelsOf, withEffortChoice, withModel } from '../agent-setup-core.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Select } from '../ui/Select.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { INITIAL_SWITCH_MODEL_STATE, MODEL_SWITCH_STARTED, SWITCH_MODEL_HINT, modelSwitchRefused, switchModelDisplayOf, unlistedModelChoice } from './switch-model-core.ts';

interface SwitchModelOptions {
  catalog: AgentModelCatalog;
  setup: AgentSetup;
  switchModel: (setup: AgentSetup) => Promise<string | null>;
}

function SwitchModelDialog(props: SwitchModelOptions & { onClose: () => void }): JSX.Element {
  const dialogState = createSyncedSignal(INITIAL_SWITCH_MODEL_STATE);
  const pickedSetup = createSyncedSignal(props.setup);
  const display = () => switchModelDisplayOf(dialogState.read());
  const modelChoices = createMemo(() => {
    const setup = pickedSetup.read();
    const unlistedModel = unlistedModelChoice(props.catalog, setup);
    const listedModels = modelsOf(props.catalog, setup.agent).map((model) => ({ value: model.id, label: model.label }));
    return unlistedModel ? [unlistedModel, ...listedModels] : listedModels;
  });
  const effortChoices = createMemo(() => effortsOf(props.catalog, pickedSetup.read()).map((effort) => ({ value: effort, label: effort })));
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
      <div class="session-model-controls">
        <Select
          label="Model"
          options={modelChoices()}
          value={pickedSetup.read().model}
          onChange={(modelId) => pickedSetup.update((current) => withModel(props.catalog, current, modelId))}
        />
        <Show when={effortChoices().length > 0}>
          <Select
            label="Effort"
            options={effortChoices()}
            value={effortOf(pickedSetup.read())}
            onChange={(effort) => pickedSetup.update((current) => withEffortChoice(current, effort))}
          />
        </Show>
      </div>
      <div class="dialog-hint" role="status">{display().statusText}</div>
      <ErrorLine text={display().errorText} />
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
