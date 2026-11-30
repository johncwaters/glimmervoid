import { Combobox as KobalteCombobox } from '@kobalte/core/combobox';
import { Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { comboboxDescriptor, createCarriedClickGuard, isSameEntry } from './combobox-core.ts';
import type { EntrySection, OptionEntry, OptionSection } from './combobox-core.ts';

interface ComboboxListStart {
  content: JSX.Element;
  optionsClass: string;
}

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
  listStart?: ComboboxListStart;
  sectionClass: string;
  sections: readonly OptionSection<Option>[];
  optionKey: (option: Option) => string;
  optionText: (option: Option) => string;
  optionClass: (option: Option) => string;
  renderOption: (option: Option) => JSX.Element;
  picked: Option | null;
  pickedMany?: readonly Option[];
  query: string;
  onQueryChange: (query: string) => void;
  onPick: (option: Option) => void;
  onEscape?: () => void;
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
    pickedMany: props.pickedMany,
  }));
  const pickedEntry = createMemo(() => descriptor().pickedEntry, { equals: isSameEntry });
  const carriedClickGuard = createCarriedClickGuard();
  const listbox = () => (
    <KobalteCombobox.Listbox
      ref={(element) => props.listRef?.(element)}
      class={props.listStart === undefined ? props.listClass : props.listStart.optionsClass}
      aria-label={props.listLabel}
      onMouseDown={(event: MouseEvent) => carriedClickGuard.onMouseDown(event)}
      aria-multiselectable={props.pickedMany === undefined ? undefined : 'true'}
    />
  );

  return (
    <KobalteCombobox<OptionEntry<Option>, EntrySection<Option>>
      class={props.class}
      data-slot={props.slot}
      open
      options={descriptor().entrySections}
      optionValue="key"
      optionTextValue="text"
      optionLabel={() => ''}
      optionGroupChildren="entries"
      value={pickedEntry()}
      onChange={(pickedEntry) => {
        if (pickedEntry !== null && !carriedClickGuard.isClickCarriedOver()) props.onPick(pickedEntry.option);
      }}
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
        <KobalteCombobox.Item
          item={itemProps.item}
          class={props.optionClass(itemProps.item.rawValue.option)}
          aria-selected={descriptor().pickedKeys.has(itemProps.item.rawValue.key) ? 'true' : 'false'}
        >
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
            value={props.query}
            onInput={(event) => props.onQueryChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              carriedClickGuard.release();
              if (event.key === 'Escape' && props.onEscape !== undefined) {
                props.onEscape();
                return;
              }
              props.onInputKeyDown?.(event, event.currentTarget.hasAttribute('aria-activedescendant'));
            }}
          />
        </KobalteCombobox.Control>
      </div>
      <Show when={props.listStart} fallback={listbox()}>
        {(listStart) => (
          <div class={props.listClass}>
            {listStart().content}
            {listbox()}
          </div>
        )}
      </Show>
    </KobalteCombobox>
  );
}
