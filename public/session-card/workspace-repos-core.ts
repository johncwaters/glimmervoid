import type { ServerMessage } from '#shared/contracts/control-messages.ts';

export interface RepoChoice {
  name: string;
  path: string;
}

type RepoListState =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'ready'; choices: RepoChoice[] };

interface WorkspaceReposState {
  list: RepoListState;
  checkedPaths: string[];
  isSaving: boolean;
  errorText: string;
}

const MIN_WORKSPACE_REPOS = 2;
export const WORKSPACE_REPOS_HINT = 'Saving restarts the session and resumes its conversation. A removed repository keeps its workspace branch, so committed work survives.';

export const INITIAL_WORKSPACE_REPOS_STATE: WorkspaceReposState = { list: { kind: 'loading' }, checkedPaths: [], isSaving: false, errorText: '' };

function repoNameOf(repoPath: string): string {
  return repoPath.split(/[\\/]/).filter(Boolean).at(-1) ?? repoPath;
}

function membershipFailureText(membership: ServerMessage): string | null {
  if (membership.type !== 'workspace-repos') return 'Unexpected reply';
  if (!membership.ok) return membership.error || 'Could not read the workspace';
  return null;
}

export function loadedWorkspaceRepos(state: WorkspaceReposState, membership: ServerMessage, scan: ServerMessage | null): WorkspaceReposState {
  const failureText = membershipFailureText(membership);
  if (failureText !== null || membership.type !== 'workspace-repos') return failedWorkspaceRepos(state, failureText ?? 'Unexpected reply');
  const choices = membership.repos.map((repoPath) => ({ name: repoNameOf(repoPath), path: repoPath }));
  const knownPaths = new Set(membership.repos);
  const directories = scan?.type === 'repo-roots-scanned' ? scan.directories : [];
  for (const project of directories.flatMap((directory) => directory.projects)) {
    if (knownPaths.has(project.path)) continue;
    knownPaths.add(project.path);
    choices.push({ name: project.name, path: project.path });
  }
  return { ...state, list: { kind: 'ready', choices }, checkedPaths: [...membership.repos] };
}

export function failedWorkspaceRepos(state: WorkspaceReposState, detail: string): WorkspaceReposState {
  return { ...state, list: { kind: 'failed' }, errorText: `Could not load repositories: ${detail}` };
}

export function toggledWorkspaceRepo(state: WorkspaceReposState, repoPath: string, isChecked: boolean): WorkspaceReposState {
  const others = state.checkedPaths.filter((path) => path !== repoPath);
  return { ...state, checkedPaths: isChecked ? [...others, repoPath] : others };
}

function checkedReposInListOrder(state: WorkspaceReposState): string[] {
  if (state.list.kind !== 'ready') return [];
  const checked = new Set(state.checkedPaths);
  return state.list.choices.map((choice) => choice.path).filter((path) => checked.has(path));
}

export function workspaceReposSaveStart(state: WorkspaceReposState): { state: WorkspaceReposState; repos: string[] | null } {
  const repos = checkedReposInListOrder(state);
  if (repos.length < MIN_WORKSPACE_REPOS) return { state: { ...state, errorText: 'Select at least two repositories.' }, repos: null };
  return { state: { ...state, errorText: '', isSaving: true }, repos };
}

export function workspaceReposSaveRefused(state: WorkspaceReposState, errorText: string): WorkspaceReposState {
  return { ...state, isSaving: false, errorText };
}

export function workspaceReposDisplayOf(state: WorkspaceReposState) {
  return {
    choices: state.list.kind === 'ready' ? state.list.choices : [],
    isLoading: state.list.kind === 'loading',
    canSave: state.list.kind === 'ready' && !state.isSaving,
    statusText: state.isSaving ? 'Saving' : '',
    errorText: state.errorText,
  };
}

export function isWorkspaceRepoChecked(state: WorkspaceReposState, repoPath: string): boolean {
  return state.checkedPaths.includes(repoPath);
}
