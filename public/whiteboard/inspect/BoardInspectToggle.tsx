import { createEffect, createMemo, useContext } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { InspectorResyncContext } from './inspector-resync.ts';

interface BoardInspectToggleProps {
  field: string;
  label: string;
  checked: boolean;
  onCommit: (checked: boolean) => void;
}

export function BoardInspectToggle(props: BoardInspectToggleProps): JSX.Element {
  let inputElement: HTMLInputElement | undefined;
  const committedChecked = createMemo(() => props.checked);
  const resyncSeq = useContext(InspectorResyncContext);

  createEffect(
    () => [committedChecked(), resyncSeq()] as const,
    ([checked]) => {
      if (inputElement) inputElement.checked = checked;
    },
  );

  return (
    <label class="wb-inspect-toggle">
      <input
        ref={(element) => { inputElement = element; }}
        class="wb-inspect-check"
        type="checkbox"
        checked={committedChecked()}
        data-field={props.field}
        onChange={(event) => props.onCommit(event.currentTarget.checked)}
      />
      <span>{props.label}</span>
    </label>
  );
}
