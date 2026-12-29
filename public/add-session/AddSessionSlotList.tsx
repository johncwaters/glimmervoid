import { For, Match, Show, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ModelFindList } from './ModelFindList.tsx';
import { SignInSlot } from './SignInSlot.tsx';
import type { AccountSlotOption, accountSlotListboxOf } from './account-choice-core.ts';
import type { SignInBox } from './sign-in-slot-core.ts';
import type { ModelListView, ModelPickerEffortOption, ModelPickerOption } from './model-picker-core.ts';
import { markAsNotCredential } from '../dom-helpers.ts';
import { AgentMark } from '../session-card/AgentMark.tsx';
import { Combobox } from '../ui/Combobox.tsx';
import { Listbox } from '../ui/Listbox.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import type {
  AgentSlotOption,
  agentSlotListboxOf,
  effortSlotListboxOf,
  projectSlotComboboxOf,
  ProjectSlotOption,
} from './add-session-picker-core.ts';

type SlotBody = 'agent' | 'account' | 'model' | 'sign-in' | 'effort' | 'project' | undefined;

interface AddSessionSlotListProps {
  slot: SlotBody;
  slotTitle: string;
  findPlaceholder: string;
  listLabel: string;
  projectQuery: string;
  modelQuery: string;
  agents: ReturnType<typeof agentSlotListboxOf>;
  accounts: ReturnType<typeof accountSlotListboxOf>;
  models: ModelListView;
  efforts: ReturnType<typeof effortSlotListboxOf>;
  projects: ReturnType<typeof projectSlotComboboxOf>;
  signInBox: SignInBox | null;
  onSkipSignIn: () => void;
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
  signInRef: (element: HTMLElement) => void;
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

function SlotTop(props: { title: string; findPlaceholder: string }): JSX.Element {
  return (
    <div class="add-session-top">
      <p class="add-session-slot-title" id="add-session-slot-title">{props.title}</p>
      <input class="dialog-input add-session-find" type="text" tabindex={-1} aria-label={props.findPlaceholder} placeholder={props.findPlaceholder} readonly />
    </div>
  );
}

export function AddSessionSlotList(props: AddSessionSlotListProps): JSX.Element {
  const slotTop = () => <SlotTop title={props.slotTitle} findPlaceholder={props.findPlaceholder} />;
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
              <AgentMark agentId={option.id} label={option.label} showShell />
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
      <Match when={props.slot === 'sign-in' ? props.signInBox : null}>
        {(box) => <>{slotTop()}<SignInSlot box={box()} onSkip={props.onSkipSignIn} panelRef={props.signInRef} /></>}
      </Match>
      <Match when={props.slot === 'model'}>
        <ModelFindList
          title={<p class="add-session-slot-title" id="add-session-slot-title">{props.slotTitle}</p>}
          placeholder={props.findPlaceholder}
          listLabel={props.listLabel}
          view={props.models}
          query={props.modelQuery}
          onQueryChange={props.onFindInput}
          onPick={props.onPickModel}
          onInputKeyDown={props.onFindKeyDown}
          onEscape={props.onEscape}
          inputRef={props.findInputRef}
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
