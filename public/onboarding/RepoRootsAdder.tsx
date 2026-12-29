import { For, Show, createMemo, createSignal, createUniqueId, flush, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { GithubConnection } from '#shared/contracts/watcher-link.ts';
import { refreshWhileShown } from '../host-ready/host-ready-changes.ts';
import { GithubConnect } from '../secrets/GithubConnect.tsx';
import { Button } from '../ui/Button.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Field } from '../ui/Field.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { mountIsland } from '../ui/island.ts';
import { cloneJobStatusText, isCloneJobUnsettled, onCloneJobsChanged } from './clone-jobs.ts';
import { gitRepoCountText } from './first-run-checklist-core.ts';
import { GithubRepoList } from './GithubRepoList.tsx';
import { createRepoRootsAdderState } from './repo-roots-adder.ts';
import type { RepoRootSource, RepoRootsAdderState } from './repo-roots-adder.ts';
import { isBlank, jobOfSource, valueToSubmit } from './repo-roots-adder-core.ts';

type RepoRootsAdderOptions = { onAdded: (source: RepoRootSource) => void; lifecycleHost?: HTMLElement };

function submitOnEnter(event: KeyboardEvent, value: string, submit: (value: string) => void): void {
  const submitted = valueToSubmit(event.key, value);
  if (submitted === null) return;
  event.preventDefault();
  submit(submitted);
}

function CloneUrlRow(props: { state: RepoRootsAdderState }): JSX.Element {
  const pastedJob = createMemo(() => jobOfSource(props.state.cloneJobs.read(), props.state.pastedSource.read()));
  const clone = (source: string) => { void props.state.clonePastedUrl(source); };
  return (
    <>
      <div class="repo-roots-adder-row">
        <TextInput
          value={props.state.cloneUrl.read()}
          placeholder="https://github.com/owner/repo"
          label="Repository URL to clone"
          onInput={(url) => {
            props.state.cloneUrl.update(url);
            flush();
          }}
          onKeyDown={(event) => submitOnEnter(event, props.state.cloneUrl.peek(), clone)}
        />
        <Button variant="secondary" label="Clone" disabled={isBlank(props.state.cloneUrl.read())} onClick={() => clone(props.state.cloneUrl.peek().trim())} />
      </div>
      <div class="repo-roots-adder-row">
        <Checkbox
          label="Full history"
          checked={props.state.isFullHistory.read()}
          hint="Off: fast blobless clone; agents can run checkout --full later"
          onChange={(checked) => {
            props.state.isFullHistory.update(checked);
            flush();
          }}
        />
      </div>
      <div class="repo-roots-adder-row repo-roots-adder-url-progress" hidden={pastedJob() === null}>
        <p class="repo-roots-adder-status" role="status">{pastedJob() ? `${pastedJob()?.name}: ${cloneJobStatusText(pastedJob())}` : ''}</p>
        <Button variant="quiet" label="Cancel" ariaLabel="Cancel the clone of the pasted URL" hidden={!isCloneJobUnsettled(pastedJob())} onClick={() => props.state.cancelPastedClone()} />
      </div>
    </>
  );
}

function FoundRoots(props: { state: RepoRootsAdderState }): JSX.Element {
  return (
    <div class="repo-roots-adder-found" hidden={props.state.suggestions.read().length === 0}>
      <span class="repo-roots-adder-label">FOUND ON THIS MACHINE</span>
      <ul class="repo-roots-adder-list">
        <For each={props.state.suggestions.read()} keyed={(suggestion) => suggestion.path}>
          {(suggestion) => (
            <li class="repo-roots-adder-suggestion">
              <span class="repo-roots-adder-path">{suggestion().label}</span>
              <span class="repo-roots-adder-count">{gitRepoCountText(suggestion().gitRepoCount)}</span>
              <Button variant="secondary" label="Add" ariaLabel={`Add ${suggestion().label}`} disabled={props.state.isBusy.read()} onClick={() => props.state.addSuggestion(suggestion().path)} />
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}

function FolderRow(props: { state: RepoRootsAdderState }): JSX.Element {
  const inputId = `repo-roots-adder-input-${createUniqueId()}`;
  let input: HTMLInputElement | undefined;
  const folderInput = () => input;
  const row = (
    <div class="repo-roots-adder-row">
      <TextInput
        ref={(element) => { input = element; }}
        id={inputId}
        listId={`${inputId}-completions`}
        value={props.state.folderPath.read()}
        placeholder="~/"
        onInput={(path) => {
          props.state.typeFolder(path);
          flush();
        }}
        onFocus={() => props.state.offerFolders()}
        onKeyDown={(event) => submitOnEnter(event, props.state.folderPath.peek(), props.state.addTypedFolder)}
      />
      <Button variant="secondary" label="Add" disabled={props.state.isBusy.read() || isBlank(props.state.folderPath.read())} onClick={() => props.state.addTypedFolder(props.state.folderPath.peek().trim())} />
      <datalist id={`${inputId}-completions`} class="repo-roots-adder-completions">
        <For each={props.state.folderEntries.read()}>
          {(entry) => <option value={entry.path} label={entry.isGit ? 'git checkout' : undefined} />}
        </For>
      </datalist>
    </div>
  );
  return (
    <div class="repo-roots-adder-folder">
      <Field label="Open a folder" labelTarget={folderInput()}>{row}</Field>
      <ErrorLine text={props.state.folderErrorLine.read()} />
    </div>
  );
}

function CreateRepoRow(props: { state: RepoRootsAdderState }): JSX.Element {
  const inputId = `repo-roots-adder-create-${createUniqueId()}`;
  let input: HTMLInputElement | undefined;
  const create = (name: string) => { void props.state.createRepo(name); };
  const row = (
    <div class="repo-roots-adder-row">
      <TextInput
        ref={(element) => { input = element; }}
        id={inputId}
        value={props.state.newRepoName.read()}
        placeholder="my-first-project"
        onInput={(name) => {
          props.state.newRepoName.update(name);
          flush();
        }}
        onKeyDown={(event) => submitOnEnter(event, props.state.newRepoName.peek(), create)}
      />
      <Button variant="secondary" label="Create" disabled={props.state.isBusy.read() || isBlank(props.state.newRepoName.read())} onClick={() => create(props.state.newRepoName.peek().trim())} />
    </div>
  );
  return (
    <div class="repo-roots-adder-create">
      <Field label="No repository yet? Create one" labelTarget={input}>{row}</Field>
      <p class="repo-roots-adder-status" role="status">{props.state.createStatus.read()}</p>
    </div>
  );
}

function RepoRootsAdder(props: { state: RepoRootsAdderState }): JSX.Element {
  const hasRepos = () => props.state.repos.read().length > 0;
  const [hasConnectionAnswer, setHasConnectionAnswer] = createSignal(false);
  const noteConnection = (connection: GithubConnection | null) => {
    setHasConnectionAnswer(true);
    props.state.noteGithubConnection(connection);
  };
  onSettled(() => onCloneJobsChanged(props.state.noteCloneJobs));
  return (
    <>
      <FoundRoots state={props.state} />
      <FolderRow state={props.state} />
      <CreateRepoRow state={props.state} />
      <div class="repo-roots-adder-github">
        <span class="repo-roots-adder-label">GITHUB</span>
        <div class="repo-roots-adder-github-box">
          <Show when={!hasConnectionAnswer()}><p class="repo-roots-adder-status">Checking GitHub.</p></Show>
          <GithubConnect layout="stacked" isHiddenWithoutConnect onConnectionChange={noteConnection} />
          <TextInput value={props.state.repoFilter.read()} placeholder="filter your repos" label="Filter your GitHub repositories" hidden={!hasRepos()} onInput={(text) => { props.state.repoFilter.update(text); }} />
          <Show when={hasRepos()}><GithubRepoList state={props.state} /></Show>
          <p class="repo-roots-adder-status">{props.state.githubHint.read()}</p>
        </div>
        <CloneUrlRow state={props.state} />
      </div>
      <ErrorLine text={props.state.errorLine.read()} />
    </>
  );
}

export function createRepoRootsAdder(options: RepoRootsAdderOptions) {
  const element = document.createElement('div');
  element.className = 'repo-roots-adder';
  const state = createRepoRootsAdderState({ onAdded: options.onAdded, isInPage: () => element.isConnected });
  mountIsland(element, () => <RepoRootsAdder state={state} />, { lifecycleHost: options.lifecycleHost });
  refreshWhileShown(options.lifecycleHost ?? element, state.relistWhileInPage);
  return { element, setSuggestions: state.setSuggestions };
}
