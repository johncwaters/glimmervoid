import { createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import ageFileUpdateAction from '../state/actions/age-file-update.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { TextInput } from '../ui/TextInput.tsx';

const UPDATE_NOTE = 'The new value replaces the saved one, and every .env.local Glimmervoid wrote this name into gets it. Surrounding spaces and line breaks are dropped.';

export function AgeFileUpdateDialog(props: { name: string; onClose: () => void }): JSX.Element {
  const [typedValue, setTypedValue] = createSignal('');
  const [isSaving, setIsSaving] = createSignal(false);
  const canSave = () => typedValue().trim() !== '' && !isSaving();
  const save = async (): Promise<void> => {
    if (!canSave()) return;
    const value = typedValue().trim();
    setIsSaving(true);
    await ageFileUpdateAction({ name: props.name, value });
    setIsSaving(false);
    props.onClose();
  };
  return (
    <Dialog
      title={`Update ${props.name}`}
      message={UPDATE_NOTE}
      confirmLabel="Save"
      confirmAction="age-file-update"
      canConfirm={canSave()}
      closeOnConfirm={false}
      defaultAction="autofocus"
      onConfirm={() => { void save(); }}
      onClose={() => props.onClose()}
    >
      <TextInput
        type="password"
        label="New value"
        onInput={(value) => setTypedValue(value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.isComposing) void save();
        }}
      />
    </Dialog>
  );
}
