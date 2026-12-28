import { createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { markAsNotCredential } from '../dom-helpers.ts';
import { Combobox } from '../ui/Combobox.tsx';
import { ModelOptionContent } from './ModelOptionContent.tsx';
import { modelOptionClassOf } from './model-picker-core.ts';
import type { ModelListView, ModelPickerOption } from './model-picker-core.ts';

interface ModelFindListProps {
  title: JSX.Element;
  placeholder: string;
  listLabel: string;
  view: ModelListView;
  query: string;
  onQueryChange: (query: string) => void;
  onPick: (option: ModelPickerOption) => void;
  onInputKeyDown?: (event: KeyboardEvent & { currentTarget: HTMLInputElement }, hasHighlightedOption: boolean) => void;
  onEscape?: () => void;
  inputRef?: (element: HTMLInputElement) => void;
  listRef?: (element: HTMLElement) => void;
}

export function ModelFindList(props: ModelFindListProps): JSX.Element {
  const hasStatus = createMemo(() => props.view.statusText !== null);
  const listStart = createMemo(() => (hasStatus() ? {
    content: <p class="add-session-list-label add-session-list-status" role="status">{props.view.statusText}</p>,
    optionsClass: 'add-session-list-options',
  } : undefined));
  return (
    <Combobox<ModelPickerOption>
      class="add-session-combobox"
      topClass="add-session-top"
      title={props.title}
      controlClass="add-session-find-control"
      inputClass="dialog-input add-session-find"
      placeholder={props.placeholder}
      listClass="add-session-list"
      listLabel={props.listLabel}
      listStart={listStart()}
      sectionClass="add-session-list-label"
      sections={props.view.sections}
      optionKey={(option) => option.key}
      optionText={(option) => option.label}
      optionClass={modelOptionClassOf}
      renderOption={(option) => <ModelOptionContent option={option} />}
      picked={props.view.picked}
      query={props.query}
      onQueryChange={props.onQueryChange}
      onPick={props.onPick}
      onInputKeyDown={props.onInputKeyDown}
      onEscape={props.onEscape}
      inputRef={(element) => props.inputRef?.(markAsNotCredential(element))}
      listRef={props.listRef}
    />
  );
}
