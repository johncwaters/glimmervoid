import { createEffect, createMemo, createUniqueId, useContext } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Select } from '../../ui/Select.tsx';
import { selectOptionsOf } from '../board-inspect-core.ts';
import type { InspectChoice } from '../board-inspect-core.ts';
import { InspectorResyncContext } from './inspector-resync.ts';

interface BoardInspectSelectProps {
  label: string;
  field: string;
  choices: readonly InspectChoice[];
  value: string;
  onCommit: (value: string) => void;
  ariaLabel?: string;
}

export function BoardInspectSelect(props: BoardInspectSelectProps): JSX.Element {
  const selectId = `wb-inspect-select-${createUniqueId()}`;
  let labelElement: HTMLLabelElement | undefined;
  const options = createMemo(() => selectOptionsOf(props.choices));
  const committedValue = createMemo(() => props.value);
  const resyncSeq = useContext(InspectorResyncContext);

  createEffect(
    () => props.field,
    (field) => {
      const selectElement = labelElement?.querySelector('select');
      if (selectElement) selectElement.dataset.field = field;
    },
  );

  createEffect(
    () => [committedValue(), resyncSeq()] as const,
    ([value]) => {
      const selectElement = labelElement?.querySelector('select');
      if (selectElement && selectElement.value !== value) selectElement.value = value;
    },
  );

  return (
    <label
      for={selectId}
      ref={(element) => {
        labelElement = element;
        const selectElement = element.querySelector('select');
        if (selectElement) selectElement.dataset.field = props.field;
      }}
      class="wb-inspect-field"
    >
      <span class="wb-inspect-label">{props.label}</span>
      <Select
        id={selectId}
        options={options()}
        value={props.value}
        size="small"
        label={props.ariaLabel}
        onChange={(value) => props.onCommit(value)}
      />
    </label>
  );
}
