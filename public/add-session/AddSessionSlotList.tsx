import { For, Match, Show, Switch, createEffect } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ModelOptionContent } from '../chat/ModelOptionContent.tsx';
import { modelOptionClassOf } from '../chat/model-picker-core.ts';
import type { ModelPickerEffortOption, ModelPickerOption } from '../chat/model-picker-core.ts';
import { markAsNotCredential } from '../dom-helpers.ts';
import { paintAgentChoiceMark } from '../session-card/agent-mark.ts';
import { Combobox } from '../ui/Combobox.tsx';
import { Listbox } from '../ui/Listbox.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import type {
  AccountSlotOption,
  AgentSlotOption,
  accountSlotListboxOf,
  agentSlotListboxOf,
  effortSlotListboxOf,
  modelSlotComboboxOf,
  projectSlotComboboxOf,
  ProjectSlotOption,
} from './add-session-picker-core.ts';

type SlotBody = 'agent' | 'account' | 'model' | 'effort' | 'project' | undefined;

interface AddSessionSlotListProps {
  slot: SlotBody;
  slotTitle: string;
  findPlaceholder: string;
  listLabel: string;
  projectQuery: string;
  modelQuery: string;
  agents: ReturnType<typeof agentSlotListboxOf>;
  accounts: ReturnType<typeof accountSlotListboxOf>;
  models: ReturnType<typeof modelSlotComboboxOf>;
  efforts: ReturnType<typeof effortSlotListboxOf>;
  projects: ReturnType<typeof projectSlotComboboxOf>;
  onFindInput: (query: string) => void;
  onFindKeyDown: (event: KeyboardEvent & { currentTarget: HTMLInputElement }, hasHighlightedOption: boolean) => void;
  onPickAgent: (option: AgentSlotOption) => void;
  onPickAccount: (option: AccountSlotOption) => void;
  onPickModel: (option: ModelPickerOption) => void;
  onPickEffort: (option: ModelPickerEffortOption) => void;
  onBackToModels: () => void;
  onPickProject: (option: ProjectSlotOption) => void;
  onEscape?: () => void;
  findInputRef: (element: HTMLInputElement) => void;
  listRef: (element: HTMLElement) => void;
}

function agentMarkRef(agentId: () => string, label: () => string) {
  let markElement: HTMLSpanElement | undefined;
  createEffect(
    () => [agentId(), label()] as const,
    ([id, text]) => {
      if (markElement) paintAgentChoiceMark(markElement, id, text);
    },
  );
  return (element: HTMLSpanElement) => {
    markElement = element;
    element.setAttribute('aria-hidden', 'true');
    paintAgentChoiceMark(element, agentId(), label());
  };
}

function ProjectOptionContent(props: { option: ProjectSlotOption }): JSX.Element {
  return (
    <>
      <span class="add-session-row-name">{props.option.name}</span>
      <Show when={props.option.kind === 'project' && props.option.counts.length > 0 ? props.option.counts : null}>
        {(counts) => (
          <span class="add-session-row-meta">
            <For each={counts()}>
              {(badge) => <span class="add-session-row-count" data-tone={badge.tone}>{`${badge.count} ${badge.label}`}</span>}
            </For>
          </span>
        )}
      </Show>
      <Show when={props.option.kind === 'project' ? props.option.ageText : null}>
        {(age) => <span class="add-session-row-meta">{age()}</span>}
      </Show>
      <Show when={props.option.kind === 'github' && props.option.metaText !== '' ? props.option.metaText : null}>
        {(meta) => <span class="add-session-row-meta">{meta()}</span>}
      </Show>
      <Show when={props.option.kind === 'choice'}>
        <span class="add-session-row-chevron" />
      </Show>
    </>
  );
}

export function AddSessionSlotList(props: AddSessionSlotListProps): JSX.Element {
  const slotTop = () => (
    <div class="add-session-top">
      <p class="add-session-slot-title" id="add-session-slot-title">{props.slotTitle}</p>
      <input class="dialog-input add-session-find" type="text" tabindex={-1} aria-label={props.findPlaceholder} placeholder={props.findPlaceholder} readonly />
    </div>
  );
  return (
    <Switch>
      <Match when={props.slot === 'agent'}>
        {slotTop()}
        <Listbox<AgentSlotOption>
          ref={props.listRef}
          class="add-session-list"
          label={props.listLabel}
          options={props.agents.options}
          optionKey={(option) => option.key}
          optionText={(option) => option.label}
          optionClass={() => 'add-session-row'}
          renderOption={(option) => (
            <>
              <span class="agent-mark" ref={agentMarkRef(() => option.id, () => option.label)} />
              <span class="add-session-row-name">{option.label}</span>
            </>
          )}
          pickedKeys={props.agents.pickedKeys}
          onPick={props.onPickAgent}
          onEscape={props.onEscape}
        />
      </Match>
      <Match when={props.slot === 'account'}>
        {slotTop()}
        <Listbox<AccountSlotOption>
          ref={props.listRef}
          class="add-session-list"
          label={props.listLabel}
          options={props.accounts.options}
          optionKey={(option) => option.key}
          optionText={(option) => option.label}
          optionClass={() => 'add-session-row'}
          renderOption={(option) => (
            <>
              <span class="add-session-row-name">{option.label}</span>
              <Show when={option.metaText}>
                {(meta) => <span class="add-session-row-meta">{meta()}</span>}
              </Show>
            </>
          )}
          pickedKeys={props.accounts.pickedKeys}
          onPick={props.onPickAccount}
          onEscape={props.onEscape}
        />
      </Match>
      <Match when={props.slot === 'effort'}>
        {slotTop()}
        <div class="add-session-list">
          <Pressable class="add-session-row add-session-row-back" data-key={props.efforts.backRow.key} onClick={() => props.onBackToModels()}>
            <span class="add-session-row-chevron" />
            <span class="add-session-row-name">{props.efforts.backRow.label}</span>
          </Pressable>
          <Listbox<ModelPickerEffortOption>
            ref={props.listRef}
            class="add-session-list-options"
            label={props.listLabel}
            options={props.efforts.options}
            optionKey={(option) => option.key}
            optionText={(option) => option.label}
            optionClass={() => 'add-session-row'}
            renderOption={(option) => <span class="add-session-row-name">{option.label}</span>}
            pickedKeys={props.efforts.pickedKeys}
            onPick={props.onPickEffort}
            onEscape={props.onEscape}
          />
        </div>
      </Match>
      <Match when={props.slot === 'model'}>
        <Combobox<ModelPickerOption>
          class="add-session-combobox"
          topClass="add-session-top"
          title={<p class="add-session-slot-title" id="add-session-slot-title">{props.slotTitle}</p>}
          controlClass="add-session-find-control"
          inputClass="dialog-input add-session-find"
          placeholder={props.findPlaceholder}
          listClass="add-session-list"
          listLabel={props.listLabel}
          sectionClass="add-session-list-label"
          sections={props.models.sections}
          optionKey={(option) => option.key}
          optionText={(option) => option.label}
          optionClass={modelOptionClassOf}
          renderOption={(option) => <ModelOptionContent option={option} />}
          picked={props.models.picked}
          query={props.modelQuery}
          onQueryChange={props.onFindInput}
          onPick={props.onPickModel}
          onInputKeyDown={props.onFindKeyDown}
          onEscape={props.onEscape}
          inputRef={(element) => props.findInputRef(markAsNotCredential(element))}
          listRef={props.listRef}
        />
      </Match>
      <Match when={props.slot === 'project'}>
        <Combobox<ProjectSlotOption>
          class="add-session-combobox"
          topClass="add-session-top"
          title={<p class="add-session-slot-title" id="add-session-slot-title">{props.slotTitle}</p>}
          controlClass="add-session-find-control"
          inputClass="dialog-input add-session-find"
          placeholder={props.findPlaceholder}
          listClass="add-session-list"
          listLabel={props.listLabel}
          sectionClass="add-session-list-label"
          sections={props.projects.sections}
          optionKey={(option) => option.key}
          optionText={(option) => option.name}
          optionClass={(option) => (option.kind === 'choice' ? 'add-session-row add-session-row-choice' : 'add-session-row')}
          renderOption={(option) => <ProjectOptionContent option={option} />}
          picked={props.projects.picked}
          query={props.projectQuery}
          onQueryChange={props.onFindInput}
          onPick={props.onPickProject}
          onInputKeyDown={props.onFindKeyDown}
          onEscape={props.onEscape}
          inputRef={(element) => props.findInputRef(markAsNotCredential(element))}
          listRef={props.listRef}
        />
      </Match>
    </Switch>
  );
}
