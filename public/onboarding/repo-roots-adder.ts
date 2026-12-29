import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { newRepoNameProblem } from '#shared/new-repository-name.ts';
import { MAX_CLONE_SOURCES_PER_REQUEST } from '#shared/contracts/control/settings-messages.ts';
import type { GithubConnection } from '#shared/contracts/watcher-link.ts';
import { sendControlRequest } from '../control-ws.ts';
import { githubRepoListHintOf } from '../secrets/github-connect-core.ts';
import addRepoRootsAction from '../state/actions/add-repo-roots.ts';
import createRepositoryAction from '../state/actions/create-repository.ts';
import { repositoryCloneJobs } from '../state/collections/repository-clones.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { cancelRepositoryClone, clonedSources, errorText, hasUnsettledCloneJobs, isCloneJobUnsettled, requestGithubRepos, requestRepositoryClones } from './clone-jobs.ts';
import type { GithubRepo } from './clone-jobs.ts';
import { reachedAccountsKey, repoRowsOf, withoutTrailingSeparators } from './repo-roots-adder-core.ts';
import type { RepoRow } from './repo-roots-adder-core.ts';

export type RepoRootSuggestion = NonNullable<ServerMessageOf<'repo-roots-scanned'>['suggestions']>[number];
export type RepoRootSource = 'typed' | 'suggested' | 'cloned-url' | 'cloned-github' | 'created';
export type RepoRootsAdderState = ReturnType<typeof createRepoRootsAdderState>;
type FolderEntry = ServerMessageOf<'folders-listed'>['entries'][number];

const FOLDER_COMPLETION_DELAY_MS = 150;
const FIRST_REPO_NAME = 'my-first-project';

export async function saveRepoRoots(addedRoots: readonly string[]): Promise<string | null> {
  const rootsToAdd = addedRoots.map((root) => root.trim()).filter(Boolean);
  if (rootsToAdd.length === 0) return null;
  const outcome = await addRepoRootsAction({ roots: rootsToAdd });
  if (!outcome.ok) return outcome.error.message;
  return null;
}

function copiedCloneJobs() {
  return repositoryCloneJobs().map((job) => ({ ...job }));
}

function createFolderCompletion() {
  const folderPath = createSyncedSignal('');
  const folderEntries = createSyncedSignal<readonly FolderEntry[]>([]);
  let folderCompletionTimer: ReturnType<typeof setTimeout> | null = null;
  let latestFolderQuery = '';

  async function completeFolder(query: string): Promise<void> {
    latestFolderQuery = query;
    const reply = await sendControlRequest('list-folders', { query }).catch(() => null);
    if (query === latestFolderQuery && reply?.type === 'folders-listed') folderEntries.update(reply.entries);
  }

  function typeFolder(path: string): void {
    folderPath.update(path);
    if (folderCompletionTimer) clearTimeout(folderCompletionTimer);
    folderCompletionTimer = setTimeout(() => { void completeFolder(folderPath.peek()); }, FOLDER_COMPLETION_DELAY_MS);
  }

  function offerFolders(): void {
    if (folderPath.peek() === '') void completeFolder('');
  }

  return { folderPath, folderEntries, typeFolder, offerFolders };
}

export function createRepoRootsAdderState({ onAdded, isInPage }: { onAdded: (source: RepoRootSource) => void; isInPage: () => boolean }) {
  const errorLine = createSyncedSignal('');
  const folderErrorLine = createSyncedSignal('');
  const isBusy = createSyncedSignal(false);
  const cloneUrl = createSyncedSignal('');
  const isFullHistory = createSyncedSignal(false);
  const newRepoName = createSyncedSignal(FIRST_REPO_NAME);
  const createStatus = createSyncedSignal('');
  const { folderPath, folderEntries, typeFolder, offerFolders } = createFolderCompletion();
  const repoFilter = createSyncedSignal('');
  const repos = createSyncedSignal<readonly GithubRepo[]>([]);
  const githubHint = createSyncedSignal('');
  const suggestions = createSyncedSignal<readonly RepoRootSuggestion[]>([]);
  const cloneJobs = createSyncedSignal(copiedCloneJobs());
  const pastedSource = createSyncedSignal<string | null>(null);
  const selectedSources = createSyncedSignal<ReadonlySet<string>>(new Set());

  const cloneKindBySource = new Map<string, RepoRootSource>();
  const seenClonedSources = new Set(clonedSources());
  let finishedCloneKind: RepoRootSource | null = null;
  let githubConnection: GithubConnection | null = null;
  let listedForConnection: string | null = null;
  let githubListState: 'unloaded' | 'loading' | 'relisting' | 'loaded' = 'unloaded';

  async function addRoots(roots: readonly string[], source: RepoRootSource, clearInput: () => void): Promise<void> {
    if (isBusy.peek()) return;
    isBusy.update(true);
    folderErrorLine.update('');
    try {
      const failure = await saveRepoRoots(roots);
      if (failure) {
        folderErrorLine.update(failure);
        return;
      }
      clearInput();
      onAdded(source);
    } catch (error) {
      folderErrorLine.update(`Could not finish: ${errorText(error)}`);
    } finally {
      isBusy.update(false);
    }
  }

  function addTypedFolder(path: string): void {
    void addRoots([withoutTrailingSeparators(path)], 'typed', () => { folderPath.update(''); });
  }

  function addSuggestion(path: string): void {
    void addRoots([path], 'suggested', () => {});
  }

  async function createRepo(name: string): Promise<void> {
    if (isBusy.peek()) return;
    const nameProblem = newRepoNameProblem(name);
    if (nameProblem) {
      createStatus.update(nameProblem);
      return;
    }
    isBusy.update(true);
    createStatus.update('Creating the repository.');
    const outcome = await createRepositoryAction({ name });
    isBusy.update(false);
    createStatus.update(outcome.ok ? '' : 'Not created.');
    if (outcome.ok) onAdded('created');
  }

  async function startClones(sources: readonly string[], cloneKind: RepoRootSource): Promise<boolean> {
    errorLine.update('');
    for (const source of sources) cloneKindBySource.set(source, cloneKind);
    const failure = await requestRepositoryClones(sources, { fullHistory: isFullHistory.peek() });
    errorLine.update(failure ?? '');
    return failure === null;
  }

  async function clonePastedUrl(source: string): Promise<void> {
    pastedSource.update(source);
    const isStarted = await startClones([source], 'cloned-url');
    if (isStarted) cloneUrl.update('');
  }

  function cloneRepo(source: string): void {
    void startClones([source], 'cloned-github');
  }

  async function cancelClone(source: string): Promise<void> {
    const failure = await cancelRepositoryClone(source);
    if (failure !== null) errorLine.update(failure);
  }

  function cancelPastedClone(): void {
    const source = pastedSource.peek();
    if (source !== null) void cancelClone(source);
  }

  function setSelected(sources: readonly string[], isSelected: boolean): void {
    const nextSources = new Set(selectedSources.peek());
    for (const source of sources) {
      if (isSelected) nextSources.add(source);
      if (!isSelected) nextSources.delete(source);
    }
    selectedSources.update(nextSources);
  }

  async function cloneSelected(): Promise<void> {
    const sources = [...selectedSources.peek()];
    for (let batchStart = 0; batchStart < sources.length; batchStart += MAX_CLONE_SOURCES_PER_REQUEST) {
      const batch = sources.slice(batchStart, batchStart + MAX_CLONE_SOURCES_PER_REQUEST);
      const isStarted = await startClones(batch, 'cloned-github');
      if (!isStarted) return;
      setSelected(batch, false);
    }
  }

  function shownRows(): RepoRow[] {
    return repoRowsOf({ repos: repos.read(), filterText: repoFilter.read(), jobs: cloneJobs.read(), selectedSources: selectedSources.read(), isUnsettled: isCloneJobUnsettled });
  }

  function dropUnselectable(): void {
    const rows = repoRowsOf({ repos: repos.peek(), filterText: '', jobs: cloneJobs.peek(), selectedSources: selectedSources.peek(), isUnsettled: isCloneJobUnsettled });
    setSelected(rows.filter((row) => !row.isSelectable).map((row) => row.source), false);
  }

  function noteCloneJobs(): void {
    cloneJobs.update(copiedCloneJobs());
    dropUnselectable();
    const isShown = isInPage();
    for (const source of clonedSources()) {
      if (seenClonedSources.has(source)) continue;
      seenClonedSources.add(source);
      if (isShown || cloneKindBySource.has(source)) finishedCloneKind ??= cloneKindBySource.get(source) ?? 'cloned-github';
    }
    if (finishedCloneKind === null || hasUnsettledCloneJobs()) return;
    const addedKind = finishedCloneKind;
    finishedCloneKind = null;
    onAdded(addedKind);
  }

  function listGithubReposAgain(): void {
    if (githubListState === 'loading' || githubListState === 'relisting') {
      githubListState = 'relisting';
      return;
    }
    githubListState = 'unloaded';
    void loadGithubRepos();
  }

  function relistWhileInPage(): void {
    if (isInPage() && githubConnection?.state === 'connected') listGithubReposAgain();
  }

  function isListingStale(): boolean {
    return githubListState === 'relisting';
  }

  async function loadGithubRepos(): Promise<void> {
    if (githubListState !== 'unloaded' || listedForConnection === null) return;
    githubListState = 'loading';
    const listing = await requestGithubRepos();
    const isStale = isListingStale();
    githubListState = 'unloaded';
    if (isStale) {
      void loadGithubRepos();
      return;
    }
    if (listing.kind !== 'listed') {
      repos.update([]);
      githubHint.update(listing.kind === 'failed' ? listing.error : githubRepoListHintOf(githubConnection));
      return;
    }
    githubListState = 'loaded';
    repos.update(listing.repos);
    githubHint.update(listing.repos.length === 0 ? 'No repositories found for this GitHub login.' : '');
    dropUnselectable();
  }

  function noteGithubConnection(connection: GithubConnection | null): void {
    if (connection === null && githubConnection !== null) return;
    githubConnection = connection;
    const reachedAccounts = reachedAccountsKey(connection);
    if (reachedAccounts === listedForConnection) return;
    listedForConnection = reachedAccounts;
    repos.update([]);
    listGithubReposAgain();
  }

  function setSuggestions(nextSuggestions: readonly RepoRootSuggestion[]): void {
    void loadGithubRepos();
    suggestions.update(nextSuggestions);
  }

  return {
    errorLine, folderErrorLine, isBusy, newRepoName, createStatus, createRepo, cloneUrl, isFullHistory, folderPath, folderEntries, repoFilter, repos, githubHint, suggestions, cloneJobs, pastedSource, selectedSources,
    addTypedFolder, addSuggestion, clonePastedUrl, cloneRepo, cancelClone, cancelPastedClone, setSelected, cloneSelected, shownRows,
    noteCloneJobs, noteGithubConnection, relistWhileInPage, typeFolder, offerFolders, setSuggestions,
  };
}
