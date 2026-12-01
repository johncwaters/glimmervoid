import { Listbox as KobalteListbox } from '@kobalte/core/listbox';
import { createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createCarriedClickGuard } from './combobox-core.ts';
import type { OptionEntry } from './combobox-core.ts';
import { listboxDescriptor, pickedEntryOf, unchangedEntriesOr } from './listbox-core.ts';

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
  const entries = createMemo<OptionEntry<Option>[]>((previousEntries) => unchangedEntriesOr(previousEntries, descriptor().entries));
  const carriedClickGuard = createCarriedClickGuard();
  let spaceHeldOnKey: string | null = null;

  return (
    <KobalteListbox<OptionEntry<Option>>
      ref={(element) => props.ref?.(element)}
      class={props.class}
      aria-label={props.label}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === 'Escape') props.onEscape?.();
      }}
      onMouseDown={(event: MouseEvent) => carriedClickGuard.onMouseDown(event)}
      options={entries()}
      optionValue="key"
      optionTextValue="text"
      value={descriptor().pickedEntryKeys}
      onChange={(keys) => {
        const pickedEntry = pickedEntryOf(entries(), keys);
        if (pickedEntry !== undefined && spaceHeldOnKey === null && !carriedClickGuard.isClickCarriedOver()) props.onPick(pickedEntry.option);
      }}
      allowDuplicateSelectionEvents
      disallowEmptySelection
      shouldSelectOnPressUp
      renderItem={(item) => (
        <KobalteListbox.Item
          item={item}
          class={props.optionClass(item.rawValue.option)}
          onKeyDown={(event: KeyboardEvent) => {
            carriedClickGuard.release();
            spaceHeldOnKey = event.key === ' ' ? item.key : null;
            if (event.key === ' ' || event.key === 'Enter') event.preventDefault();
          }}
          onPointerDown={() => { spaceHeldOnKey = null; }}
          onKeyUp={(event: KeyboardEvent) => {
            if (event.key !== ' ') return;
            const isSpaceReleasedOnItsRow = spaceHeldOnKey === item.key;
            spaceHeldOnKey = null;
            if (isSpaceReleasedOnItsRow) props.onPick(item.rawValue.option);
          }}
        >
          {props.renderOption(item.rawValue.option)}
        </KobalteListbox.Item>
      )}
    />
  );
}
