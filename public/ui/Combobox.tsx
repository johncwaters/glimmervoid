import { Combobox as KobalteCombobox } from '@kobalte/core/combobox';
import { Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { comboboxDescriptor, isSameEntry } from './combobox-core.ts';
import type { EntrySection, OptionEntry, OptionSection } from './combobox-core.ts';

interface ComboboxProps<Option> {
  class: string;
  slot?: string;
  topClass: string;
  title: JSX.Element;
  controlClass: string;
  inputClass: string;
  placeholder: string;
  listClass: string;
  listLabel: string;
  sectionClass: string;
  sections: readonly OptionSection<Option>[];
  optionKey: (option: Option) => string;
  optionText: (option: Option) => string;
  optionClass: (option: Option) => string;
  renderOption: (option: Option) => JSX.Element;
  picked: Option | null;
  query: string;
  onQueryChange: (query: string) => void;
  onPick: (option: Option) => void;
  onInputKeyDown?: (event: KeyboardEvent & { currentTarget: HTMLInputElement }, hasHighlightedOption: boolean) => void;
  inputRef?: (element: HTMLInputElement) => void;
  listRef?: (element: HTMLElement) => void;
}

export function Combobox<Option>(props: ComboboxProps<Option>): JSX.Element {
  const descriptor = createMemo(() => comboboxDescriptor({
    sections: props.sections,
    optionKey: props.optionKey,
    optionText: props.optionText,
    picked: props.picked,
  }));
  const pickedEntry = createMemo(() => descriptor().pickedEntry, { equals: isSameEntry });

  return (
    <KobalteCombobox<OptionEntry<Option>, EntrySection<Option>>
      class={props.class}
      data-slot={props.slot}
      open
      options={descriptor().entrySections}
      optionValue="key"
      optionTextValue="text"
      optionLabel={() => props.query}
      optionGroupChildren="entries"
      value={pickedEntry()}
      onChange={(entry) => {
        if (entry !== null) props.onPick(entry.option);
      }}
      onInputChange={(query) => props.onQueryChange(query)}
      defaultFilter={() => true}
      allowsEmptyCollection
      noResetInputOnBlur
      allowDuplicateSelectionEvents
      disallowEmptySelection
      closeOnSelection={false}
      sectionComponent={(sectionProps) => (
        <Show when={sectionProps.section.rawValue.label}>
          {(label) => <KobalteCombobox.Section class={props.sectionClass}>{label()}</KobalteCombobox.Section>}
        </Show>
      )}
      itemComponent={(itemProps) => (
        <KobalteCombobox.Item item={itemProps.item} class={props.optionClass(itemProps.item.rawValue.option)}>
          {props.renderOption(itemProps.item.rawValue.option)}
        </KobalteCombobox.Item>
      )}
    >
      <div class={props.topClass}>
        {props.title}
        <KobalteCombobox.Control class={props.controlClass} aria-label={props.placeholder}>
          <KobalteCombobox.Input
            ref={(element) => props.inputRef?.(element)}
            class={props.inputClass}
            placeholder={props.placeholder}
            onKeyDown={(event) => props.onInputKeyDown?.(event, event.currentTarget.hasAttribute('aria-activedescendant'))}
          />
        </KobalteCombobox.Control>
      </div>
      <KobalteCombobox.Listbox ref={(element) => props.listRef?.(element)} class={props.listClass} aria-label={props.listLabel} />
    </KobalteCombobox>
  );
}
