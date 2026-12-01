import { For, Match, Show, Switch } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ModelOptionContent } from '../chat/ModelOptionContent.tsx';
import { modelOptionClassOf } from '../chat/model-picker-core.ts';
import type { ModelPickerEffortOption, ModelPickerOption } from '../chat/model-picker-core.ts';
import { markAsNotCredential } from '../dom-helpers.ts';
import { Button } from '../ui/Button.tsx';
import { Combobox } from '../ui/Combobox.tsx';
import { Listbox } from '../ui/Listbox.tsx';
import { Segmented } from '../ui/Segmented.tsx';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { ADD_SESSION_PLACES } from './add-session-picker-core.ts';
import type {
  AccountSlotOption,
  AddSessionPanelKind,
  AddSessionPlace,
  accountSlotListboxOf,
  effortSlotListboxOf,
  modelSlotComboboxOf,
  projectSlotComboboxOf,
  ProjectSlotOption,
  workspaceComboboxOf,
  WorkspaceRepoOption,
} from './add-session-picker-core.ts';

interface AddSessionPanelProps {
  panel: AddSessionPanelKind;
  emptyText: string | null;
  place: AddSessionPlace;
  projectQuery: string;
  workspaceQuery: string;
  modelQuery: string;
  folderPath: string;
  isRepoRootsAdderShown: boolean;
  repoRootsAdder: HTMLElement;
  scanStatusTone: 'busy' | 'error' | null;
  scanStatusText: string;
  accounts: ReturnType<typeof accountSlotListboxOf>;
  models: ReturnType<typeof modelSlotComboboxOf>;
  efforts: ReturnType<typeof effortSlotListboxOf>;
  projects: ReturnType<typeof projectSlotComboboxOf>;
  workspace: ReturnType<typeof workspaceComboboxOf>;
  onPickPlace: (place: AddSessionPlace) => void;
  onProjectFindInput: (query: string) => void;
  onProjectFindKeyDown: FindKeyDown;
  onModelFindInput: (query: string) => void;
  onModelFindKeyDown: FindKeyDown;
  onWorkspaceFindInput: (query: string) => void;
  onFolderPathInput: (folderPath: string) => void;
  onFolderPathKeyDown: (event: KeyboardEvent) => void;
  onPickAccount: (option: AccountSlotOption) => void;
  onPickModel: (option: ModelPickerOption) => void;
  onPickEffort: (option: ModelPickerEffortOption) => void;
  onPickProject: (option: ProjectSlotOption) => void;
  onToggleRepo: (option: WorkspaceRepoOption) => void;
  onScanAgain: () => void;
  onEscape?: () => void;
  projectFindRef: (element: HTMLInputElement) => void;
}

type FindKeyDown = (event: KeyboardEvent & { currentTarget: HTMLInputElement }, hasHighlightedOption: boolean) => void;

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
    </>
  );
}

export function AddSessionPanel(props: AddSessionPanelProps): JSX.Element {
  const placeSwitch = () => <Segmented label="Where to start" options={ADD_SESSION_PLACES} value={props.place} width="fill" onChange={props.onPickPlace} />;
  const repoRootsListStart = {
    content: (
      <div class="dialog-repo-roots" id="add-session-repo-roots" ref={(element) => { element.append(props.repoRootsAdder); }}>
        <p class="dialog-repo-roots-title" id="add-session-repo-roots-title">Add a repository</p>
        <p class="dialog-repo-roots-desc">Add the folder that holds your git checkouts. Its repos show up right here.</p>
      </div>
    ),
    optionsClass: 'add-session-list-options',
  };
  const scanRow = () => (
    <div class="add-session-scan">
      <ActionStatusLine class="dialog-hint add-session-status" tone={props.scanStatusTone} text={props.scanStatusText} />
      <Button variant="secondary" size="small" label="Scan again" onClick={() => props.onScanAgain()} />
    </div>
  );
  return (
    <>
      <Show when={props.panel === 'project' || props.panel === 'workspace' || props.panel === 'folder'}>{placeSwitch()}</Show>
      <Switch>
        <Match when={props.panel === 'empty'}>
          <p class="add-session-list add-session-empty">{props.emptyText}</p>
        </Match>
        <Match when={props.panel === 'project'}>
          <Combobox<ProjectSlotOption>
            class="add-session-combobox"
            topClass="add-session-top"
            title={null}
            controlClass="add-session-find-control"
            inputClass="dialog-input add-session-find"
            placeholder="Find a project, or #128 for an issue"
            listClass="add-session-list"
            listLabel="Projects"
            listStart={props.isRepoRootsAdderShown ? repoRootsListStart : undefined}
            sectionClass="add-session-list-label"
            sections={props.projects.sections}
            optionKey={(option) => option.key}
            optionText={(option) => option.name}
            optionClass={() => 'add-session-row'}
            renderOption={(option) => <ProjectOptionContent option={option} />}
            picked={props.projects.picked}
            query={props.projectQuery}
            onQueryChange={props.onProjectFindInput}
            onPick={props.onPickProject}
            onInputKeyDown={props.onProjectFindKeyDown}
            onEscape={props.onEscape}
            inputRef={(element) => props.projectFindRef(markAsNotCredential(element))}
          />
          {scanRow()}
        </Match>
        <Match when={props.panel === 'workspace'}>
          <Combobox<WorkspaceRepoOption>
            class="add-session-combobox"
            topClass="add-session-top"
            title={null}
            controlClass="add-session-find-control"
            inputClass="dialog-input add-session-find"
            placeholder="Find a repository"
            listClass="add-session-list"
            listLabel="Workspace repositories"
            sectionClass="add-session-list-label"
            sections={props.workspace.sections}
            optionKey={(option) => option.key}
            optionText={(option) => option.name}
            optionClass={() => 'add-session-row'}
            renderOption={(option) => (
              <>
                <span class="add-session-row-tick" />
                <span class="add-session-row-name">{option.name}</span>
              </>
            )}
            picked={null}
            pickedMany={props.workspace.picked}
            query={props.workspaceQuery}
            onQueryChange={props.onWorkspaceFindInput}
            onPick={props.onToggleRepo}
            onEscape={props.onEscape}
            inputRef={(element) => { markAsNotCredential(element); }}
          />
          {scanRow()}
        </Match>
        <Match when={props.panel === 'folder'}>
          <input
            ref={(element) => { markAsNotCredential(element); }}
            type="text"
            class="dialog-input"
            id="add-session-path"
            placeholder="Full path to the folder"
            autocomplete="off"
            spellcheck={false}
            aria-label="Folder path"
            value={props.folderPath}
            onInput={(event) => props.onFolderPathInput(event.currentTarget.value)}
            onKeyDown={(event) => props.onFolderPathKeyDown(event)}
          />
        </Match>
        <Match when={props.panel === 'account'}>
          <Listbox<AccountSlotOption>
            class="add-session-list"
            label="Accounts"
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
        <Match when={props.panel === 'model'}>
          <Combobox<ModelPickerOption>
            class="add-session-combobox"
            topClass="add-session-top"
            title={null}
            controlClass="add-session-find-control"
            inputClass="dialog-input add-session-find"
            placeholder="Find or type a model"
            listClass="add-session-list"
            listLabel="Models"
            sectionClass="add-session-list-label"
            sections={props.models.sections}
            optionKey={(option) => option.key}
            optionText={(option) => option.label}
            optionClass={modelOptionClassOf}
            renderOption={(option) => <ModelOptionContent option={option} />}
            picked={props.models.picked}
            query={props.modelQuery}
            onQueryChange={props.onModelFindInput}
            onPick={props.onPickModel}
            onInputKeyDown={props.onModelFindKeyDown}
            onEscape={props.onEscape}
            inputRef={(element) => { markAsNotCredential(element); }}
          />
        </Match>
        <Match when={props.panel === 'effort'}>
          <Listbox<ModelPickerEffortOption>
            class="add-session-list"
            label="Efforts"
            options={props.efforts.options}
            optionKey={(option) => option.key}
            optionText={(option) => option.label}
            optionClass={() => 'add-session-row'}
            renderOption={(option) => <span class="add-session-row-name">{option.label}</span>}
            pickedKeys={props.efforts.pickedKeys}
            onPick={props.onPickEffort}
            onEscape={props.onEscape}
          />
        </Match>
      </Switch>
    </>
  );
}
