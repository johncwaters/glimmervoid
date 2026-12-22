import type { JSX } from '@solidjs/web';
import { Dialog } from '../ui/Dialog.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { TextInput } from '../ui/TextInput.tsx';
import { beginRenameSubmit, failRenameSubmit, openRenameDialogState, renameDialogDisplayOf } from './settings-accounts-core.ts';
import { renameAgentAccount } from './settings-panel-bridge.ts';
import { decideDraftKeydown } from './settings-view-core.ts';

interface RenameAccountDialogProps {
  agent: string;
  accountId: string | null;
  currentLabel: string;
  onClose: () => void;
}

function RenameAccountDialog(props: RenameAccountDialogProps): JSX.Element {
  const dialogState = createSyncedSignal(openRenameDialogState(props.accountId, props.currentLabel));
  const display = () => renameDialogDisplayOf(dialogState.read());
  let nameInput: HTMLInputElement | undefined;

  const submitRename = async (): Promise<void> => {
    if (!nameInput) return;
    dialogState.update(beginRenameSubmit);
    const error = await renameAgentAccount(props.accountId, nameInput.value, props.agent);
    if (error === null) {
      props.onClose();
      return;
    }
    dialogState.update((state) => failRenameSubmit(state, error));
  };

  return (
    <Dialog
      title={display().title}
      confirmLabel="Rename"
      confirmAction="rename-agent-account"
      canConfirm={display().canConfirm}
      closeOnConfirm={false}
      defaultAction="autofocus"
      onConfirm={() => { void submitRename(); }}
      onClose={() => props.onClose()}
    >
      <TextInput
        label="Account name"
        onKeyDown={(event) => {
          if (decideDraftKeydown(event.key, event.shiftKey, event.isComposing, event.keyCode, false) === 'commit') void submitRename();
        }}
        ref={(element) => {
          nameInput = element;
          element.value = props.currentLabel;
          requestAnimationFrame(() => element.select());
        }}
      />
      <ErrorLine text={display().errorText} />
    </Dialog>
  );
}

export function openRenameAccountDialog(agent: string, accountId: string | null, currentLabel: string): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let disposeIsland = (): void => {};
  const close = (): void => {
    disposeIsland();
    host.remove();
  };
  disposeIsland = mountIsland(host, () => RenameAccountDialog({ agent, accountId, currentLabel, onClose: close }));
}
