import { createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { AgentModelCatalog, AgentSetup } from '#shared/contracts/agent-models.ts';
import { setupControls } from '../arena/setup-controls.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { INITIAL_SWITCH_MODEL_STATE, MODEL_SWITCH_STARTED, SWITCH_MODEL_HINT, modelSwitchRefused, switchModelDisplayOf, unlistedModelChoice } from './switch-model-core.ts';

interface SwitchModelOptions {
  catalog: AgentModelCatalog;
  setup: AgentSetup;
  switchModel: (setup: AgentSetup) => Promise<string | null>;
}

function modelControls(catalog: AgentModelCatalog, setup: AgentSetup, onPick: (next: AgentSetup) => void): HTMLElement {
  const controls = setupControls(catalog, setup, onPick, { showsAgent: false });
  const unlistedModel = unlistedModelChoice(catalog, setup);
  const modelSelect = controls.querySelector<HTMLSelectElement>('select[aria-label="Model"]');
  if (unlistedModel && modelSelect) modelSelect.prepend(new Option(unlistedModel.label, unlistedModel.value, true, true));
  return controls;
}

function SwitchModelDialog(props: SwitchModelOptions & { onClose: () => void }): JSX.Element {
  const dialogState = createSyncedSignal(INITIAL_SWITCH_MODEL_STATE);
  const pickedSetup = createSyncedSignal(props.setup);
  const display = () => switchModelDisplayOf(dialogState.read());
  const controls = createMemo(() => modelControls(props.catalog, pickedSetup.read(), pickedSetup.update));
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
      <div class="session-model-controls">{controls()}</div>
      <div class="dialog-hint" role="status">{display().statusText}</div>
      <div class="dialog-error">{display().errorText}</div>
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
