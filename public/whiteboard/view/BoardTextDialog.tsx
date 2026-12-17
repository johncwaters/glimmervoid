import { createSignal, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Dialog } from '../../ui/Dialog.tsx';
import { Field } from '../../ui/Field.tsx';
import { TextInput } from '../../ui/TextInput.tsx';
import { mountIsland } from '../../ui/island.ts';

interface BoardTextDialogOptions {
  title: string;
  label: string;
  confirmLabel: string;
  placeholder: string;
  maxLength: number;
  initialValue?: string;
  message?: string;
  onSubmit: (value: string) => Promise<string | null>;
}

interface BoardTextDialogProps {
  options: BoardTextDialogOptions;
  onDisposed: () => void;
}

function BoardTextDialog(props: BoardTextDialogProps): JSX.Element {
  const [phase, setPhase] = createSignal<'open' | 'submitting' | 'closed'>('open');
  const [errorText, setErrorText] = createSignal<string | undefined>(undefined);
  let inputElement: HTMLInputElement | undefined;
  let valueText = props.options.initialValue ?? '';

  const finishClose = (): void => {
    if (phase() === 'closed') return;
    setPhase('closed');
    flush();
    queueMicrotask(props.onDisposed);
  };

  const submit = async (): Promise<void> => {
    if (phase() !== 'open') return;
    const trimmed = (inputElement?.value ?? valueText).trim();
    if (!trimmed) {
      setErrorText(`${props.options.label} is empty.`);
      return;
    }
    setPhase('submitting');
    flush();
    const error = await props.options.onSubmit(trimmed);
    if (phase() === 'closed') return;
    if (error) {
      setPhase('open');
      setErrorText(error);
      return;
    }
    finishClose();
  };

  return (
    <Dialog
      open={phase() !== 'closed'}
      title={props.options.title}
      message={props.options.message}
      confirmLabel={props.options.confirmLabel}
      confirmAction="confirm-board-dialog"
      canConfirm={phase() === 'open'}
      closeOnConfirm={false}
      onConfirm={() => void submit()}
      onClose={finishClose}
    >
      <Field label={props.options.label} error={errorText()}>
        <TextInput
          placeholder={props.options.placeholder}
          value={valueText}
          ref={(element) => {
            inputElement = element;
            element.maxLength = props.options.maxLength;
            requestAnimationFrame(() => element.focus());
          }}
          onInput={(nextValue) => { valueText = nextValue; }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            void submit();
          }}
        />
      </Field>
    </Dialog>
  );
}

export function openBoardTextDialog(options: BoardTextDialogOptions): void {
  const host = (<div />) as HTMLDivElement;
  document.body.append(host);
  let disposeIsland: (() => void) | undefined;
  const dispose = (): void => {
    disposeIsland?.();
    host.remove();
  };
  disposeIsland = mountIsland(
    host,
    () => <BoardTextDialog options={options} onDisposed={dispose} />,
    { lifecycleHost: document.body },
  );
  flush();
}
