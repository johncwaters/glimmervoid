import { Listbox as KobalteListbox } from '@kobalte/core/listbox';
import { createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { OptionEntry } from './combobox-core.ts';
import { listboxDescriptor, pickedEntryOf } from './listbox-core.ts';

interface ListboxProps<Option> {
  class: string;
  label: string;
  options: readonly Option[];
  optionKey: (option: Option) => string;
  optionText: (option: Option) => string;
  optionClass: (option: Option) => string;
  renderOption: (option: Option) => JSX.Element;
  pickedKeys: readonly string[];
  onPick: (option: Option) => void;
  onEscape?: () => void;
  ref?: (element: HTMLElement) => void;
}

export function Listbox<Option>(props: ListboxProps<Option>): JSX.Element {
  const descriptor = createMemo(() => listboxDescriptor({
    options: props.options,
    optionKey: props.optionKey,
    optionText: props.optionText,
    pickedKeys: props.pickedKeys,
  }));

  return (
    <KobalteListbox<OptionEntry<Option>>
      ref={(element) => props.ref?.(element)}
      class={props.class}
      aria-label={props.label}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === 'Escape') props.onEscape?.();
      }}
      options={descriptor().entries}
      optionValue="key"
      optionTextValue="text"
      value={descriptor().pickedEntryKeys}
      onChange={(keys) => {
        const pickedEntry = pickedEntryOf(descriptor().entries, keys);
        if (pickedEntry !== undefined) props.onPick(pickedEntry.option);
      }}
      allowDuplicateSelectionEvents
      disallowEmptySelection
      renderItem={(item) => (
        <KobalteListbox.Item item={item} class={props.optionClass(item.rawValue.option)}>
          {props.renderOption(item.rawValue.option)}
        </KobalteListbox.Item>
      )}
    />
  );
}
