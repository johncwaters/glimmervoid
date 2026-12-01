import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import { AgentModelCatalog } from '#shared/contracts/agent-models.ts';
import type { AgentSetup, ModelSelection } from '#shared/contracts/agent-models.ts';
import type { ServerMessage, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { RepositoryCloneJob } from '#shared/contracts/control/settings-messages.ts';
import type { StartPicks } from '#shared/contracts/start-picks.ts';
import { elapsedText } from '#shared/display-text.ts';
import { decidePermissions } from '#shared/session-permissions.ts';
import { emptyStartPicks, rememberedSelectionFor } from '#shared/start-picks-core.ts';
import { filterRows, lastPathSegment, orderRecentRows, sessionNameBase } from '../add-session-core.ts';
import type { LiveSession, RecentRow, ScannedProject } from '../add-session-core.ts';
import { configuredSetup, defaultSetup, effortOf, modelsOf, withEffortChoice } from '../arena/lineup-core.ts';
import {
  effortPickerOptionsOf,
  firstModelPickOf,
  hasModelEfforts,
  modelLabelOf,
  modelPickerSectionsOf,
  pickedModelOptionOf,
  setupAfterModelPick,
  setupAfterTypedPick,
} from '../chat/model-picker-core.ts';
import type { ModelPickerOption } from '../chat/model-picker-core.ts';
import type { OptionSection } from '../ui/combobox-core.ts';
import { DEFAULT_AGENT_ID, SHELL_AGENT_ID, decideAgentAvailability, decideAgentPicker } from '../session-card/agent-core.ts';

export type GithubRepo = ServerMessageOf<'github-repos-listed'>['repos'][number];
type RepoRootSuggestion = NonNullable<ServerMessageOf<'repo-roots-scanned'>['suggestions']>[number];
type AddSessionTab = 'project' | 'account' | 'model' | 'effort';
export type AddSessionPlace = 'project' | 'workspace' | 'folder';

export type AddSessionPanelKind = Exclude<AddSessionTab, 'project'> | AddSessionPlace | 'empty';

type AddSessionProjectPick =
  | { readonly kind: 'none' }
  | { readonly kind: 'project'; readonly row: RecentRow }
  | { readonly kind: 'github'; readonly repo: GithubRepo }
  | { readonly kind: 'issue'; readonly project: ScannedProject; readonly issueNumber: number; readonly listedFirstPath: string | null };

type AddSessionWorkState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy'; readonly statusText: string };

type AddSessionScanState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'busy'; readonly text: string }
  | { readonly kind: 'error'; readonly text: string }
  | { readonly kind: 'empty'; readonly suggestions: readonly RepoRootSuggestion[] };

interface PermissionSettings {
  readonly isSaneYoloInstalled: boolean;
  readonly isSaneYoloSettingOn: boolean;
  readonly skipsPermissionsByDefault: boolean;
}

export interface AddSessionPickerState {
  readonly isStudio: boolean;
  readonly rememberedPicks: StartPicks;
  readonly tab: AddSessionTab;
  readonly place: AddSessionPlace;
  readonly projectPick: AddSessionProjectPick;
  readonly scannedProjects: readonly ScannedProject[];
  readonly recentRows: readonly RecentRow[];
  readonly githubRepos: readonly GithubRepo[];
  readonly projectFolderNames: readonly string[] | null;
  readonly agentOptions: readonly { readonly id: string; readonly label: string }[];
  readonly defaultAgentId: string;
  readonly selectedAgentId: string;
  readonly settingsState: 'loading' | 'loaded' | 'failed';
  readonly settingsLoadCount: number;
  readonly agentsLoadCount: number;
  readonly agentWarning: { readonly text: string; readonly id: string | null } | null;
  readonly settingsWarning: string | null;
  readonly permissions: PermissionSettings;
  readonly spawnGate: 'open' | 'blocked';
  readonly workState: AddSessionWorkState;
  readonly agentListState: 'loading' | 'settled';
  readonly operatorAccountChoice: { readonly agentId: string; readonly accountId: string } | null;
  readonly agentModelCatalog: AgentModelCatalog;
  readonly operatorSetup: AgentSetup | null;
  readonly shownAccountValue: string;
  readonly pickedRepoPaths: readonly string[];
  readonly projectQuery: string;
  readonly issueListedFirstPath: string | null;
  readonly scanCount: number;
  readonly modelQuery: string;
  readonly workspaceQuery: string;
  readonly folderPath: string;
  readonly errorText: string;
  readonly scanState: AddSessionScanState;
  readonly isRepoRootsAdderShown: boolean;
}

export interface AddSessionTabItem {
  readonly value: AddSessionTab;
  readonly label: string;
  readonly triggerId: string;
  readonly panelId: string;
}

interface AddSessionDisplay {
  readonly valueByTab: Readonly<Record<AddSessionTab, string | null>>;
  readonly panel: AddSessionPanelKind;
  readonly emptyText: string | null;
  readonly isPickingLocked: boolean;
  readonly confirmDisabled: boolean;
  readonly unprotectedHintText: string | null;
  readonly signInHintText: string | null;
  readonly scanStatusTone: 'busy' | 'error' | null;
  readonly scanStatusText: string;
  readonly startStatusTone: 'busy' | null;
  readonly startStatusText: string;
}

interface LiveCountBadge {
  readonly count: number;
  readonly label: string;
  readonly tone: 'running' | 'waiting';
}

export type ProjectSlotOption =
  | { readonly kind: 'issue'; readonly key: string; readonly name: string; readonly project: ScannedProject; readonly issueNumber: number }
  | { readonly kind: 'project'; readonly key: string; readonly name: string; readonly row: RecentRow; readonly counts: readonly LiveCountBadge[]; readonly ageText: string | null }
  | { readonly kind: 'github'; readonly key: string; readonly name: string; readonly repo: GithubRepo; readonly metaText: string };

export interface AgentSlotOption {
  readonly key: string;
  readonly id: string;
  readonly label: string;
}

export interface AccountSlotOption {
  readonly key: string;
  readonly value: string;
  readonly label: string;
  readonly metaText: string | null;
}

export interface WorkspaceRepoOption {
  readonly key: string;
  readonly name: string;
  readonly path: string;
}

interface SlotListbox<Option> {
  readonly options: readonly Option[];
  readonly pickedKeys: readonly string[];
}

interface SlotCombobox<Option> {
  readonly sections: readonly OptionSection<Option>[];
  readonly picked: Option | null;
}

interface WorkspaceCombobox {
  readonly sections: readonly OptionSection<WorkspaceRepoOption>[];
  readonly picked: readonly WorkspaceRepoOption[];
}

export type AddSessionRequestPayload =
  | { readonly requestType: 'add-session'; readonly message: Record<string, unknown>; readonly timeoutMs: number }
  | { readonly requestType: 'pack-launch'; readonly message: { readonly pack: string; readonly launcherId: string }; readonly timeoutMs: number }
  | { readonly requestType: 'open-issue-session'; readonly message: Record<string, unknown>; readonly timeoutMs: number };

type StartSubmissionDecision =
  | { readonly kind: 'noop' }
  | { readonly kind: 'error'; readonly state: AddSessionPickerState }
  | { readonly kind: 'clone-then-submit'; readonly state: AddSessionPickerState; readonly repo: GithubRepo }
  | { readonly kind: 'request'; readonly state: AddSessionPickerState; readonly request: AddSessionRequestPayload };

type AddSessionActionOutcomeDecision =
  | { readonly kind: 'started'; readonly sessionId: string | null }
  | { readonly kind: 'refused'; readonly errorText: string };

const NO_AGENT_ID = '';
const ISSUE_REPLY_TIMEOUT_MS = 90_000;
export const ADD_SESSION_PANEL_ID = 'add-session-panel';
export const ADD_SESSION_TABS: readonly AddSessionTabItem[] = [
  { value: 'project', label: 'Project', triggerId: 'add-session-tab-project', panelId: ADD_SESSION_PANEL_ID },
  { value: 'account', label: 'Account', triggerId: 'add-session-tab-account', panelId: ADD_SESSION_PANEL_ID },
  { value: 'model', label: 'Model', triggerId: 'add-session-tab-model', panelId: ADD_SESSION_PANEL_ID },
  { value: 'effort', label: 'Effort', triggerId: 'add-session-tab-effort', panelId: ADD_SESSION_PANEL_ID },
];
export const ADD_SESSION_PLACES: readonly { readonly value: AddSessionPlace; readonly label: string }[] = [
  { value: 'project', label: 'One' },
  { value: 'workspace', label: 'Several' },
  { value: 'folder', label: 'Folder' },
];
const NO_PROJECT_PICK: AddSessionProjectPick = { kind: 'none' };
const UNPROTECTED_ASKS_TEXT = 'Sane YOLO is not available here, so the agent asks before acting.';
const SIGN_IN_ON_START_TEXT = 'The session opens on its sign-in; follow it in the terminal once.';
const UNPROTECTED_SKIPS_TEXT = 'Sane YOLO is not available here, so this session skips permission prompts unprotected.';

function isSaneYoloAvailable(settings: unknown): boolean {
  if (typeof settings !== 'object' || settings === null) return false;
  return 'saneYoloAvailable' in settings && settings.saneYoloAvailable === true;
}

function settingFlag(settings: unknown, key: string): boolean | null {
  if (typeof settings !== 'object' || settings === null || !(key in settings)) return null;
  const value: unknown = Reflect.get(settings, key);
  return typeof value === 'boolean' ? value : null;
}

function formatRelativeAge(receivedAt: number, nowMs: number): string {
  const elapsedMs = nowMs - receivedAt;
  if (!Number.isFinite(elapsedMs)) return 'just now';
  return elapsedText(elapsedMs, { rounding: 'floor', wording: 'abbreviated', suffix: ' ago', justNowBelowSeconds: 60 });
}

function scannedProjectsOf(message: ServerMessage): ScannedProject[] {
  if (message.type !== 'repo-roots-scanned') return [];
  return message.directories.flatMap((directory) => directory.projects.map(({ name, path, lastActivityMs }) => ({ name, path, lastActivityMs })));
}

function repoFolderNameOf(repo: GithubRepo): string {
  return lastPathSegment(repo.fullName).toLowerCase();
}

function isShellChosen(state: AddSessionPickerState): boolean {
  return state.selectedAgentId === SHELL_AGENT_ID;
}

function agentLabelOf(state: AddSessionPickerState, agentId: string): string | null {
  return state.agentOptions.find((agentOption) => agentOption.id === agentId)?.label ?? null;
}

function pickAgentIdForState(state: AddSessionPickerState, rememberedAgentId: string | null): string {
  if (rememberedAgentId === null || rememberedAgentId === SHELL_AGENT_ID) return state.defaultAgentId;
  return state.agentOptions.some((agentOption) => agentOption.id === rememberedAgentId) ? rememberedAgentId : state.defaultAgentId;
}

function isModelPickable(catalog: AgentModelCatalog, agentId: string): boolean {
  if (agentId === NO_AGENT_ID || agentId === SHELL_AGENT_ID) return false;
  return modelsOf(catalog, agentId).length > 0;
}

function shownSetupOf(state: AddSessionPickerState): AgentSetup {
  if (state.operatorSetup?.agent === state.selectedAgentId) return state.operatorSetup;
  const remembered = rememberedSelectionFor(state.rememberedPicks, state.selectedAgentId, state.agentModelCatalog);
  if (remembered !== null) return { ...remembered, instructions: '' };
  return configuredSetup(state.agentModelCatalog, state.selectedAgentId) ?? defaultSetup(state.agentModelCatalog, state.selectedAgentId);
}

function setupForStartOf(state: AddSessionPickerState): ModelSelection | null {
  const setup = isModelPickable(state.agentModelCatalog, state.selectedAgentId) && state.operatorSetup?.agent === state.selectedAgentId
    ? state.operatorSetup
    : null;
  if (setup === null) return null;
  const { instructions: _instructions, ...selection } = setup;
  return selection;
}

function pickableAccountsOf(accounts: readonly AgentAccountStatus[]): AgentAccountStatus[] {
  const nonPending = accounts.filter((account) => !account.isPending);
  return nonPending.some((account) => account.accountId !== null) ? nonPending : [];
}

function resolveShownAccountValue(state: AddSessionPickerState, accounts: readonly AgentAccountStatus[]): string {
  const pickable = pickableAccountsOf(accounts);
  const chosenValue = state.operatorAccountChoice?.agentId === state.selectedAgentId ? state.operatorAccountChoice.accountId : null;
  const defaultValue = pickable.find((account) => account.isDefault)?.accountId ?? '';
  const isChosenListed = chosenValue !== null && pickable.some((account) => (account.accountId ?? '') === chosenValue);
  return isChosenListed ? chosenValue : defaultValue;
}

function accountForStartOf(state: AddSessionPickerState, accounts: readonly AgentAccountStatus[]): AgentAccountStatus | null {
  const nonPending = accounts.filter((account) => !account.isPending);
  if (pickableAccountsOf(accounts).length <= 1) return nonPending.find((account) => account.isDefault) ?? null;
  return nonPending.find((account) => (account.accountId ?? '') === state.shownAccountValue) ?? null;
}

function githubRowsOfferedOf(state: AddSessionPickerState): { name: string; repo: GithubRepo }[] {
  if (state.projectFolderNames === null) return [];
  const folderNameSet = new Set(state.projectFolderNames);
  return state.githubRepos
    .filter((repo) => !folderNameSet.has(repoFolderNameOf(repo)))
    .map((repo) => ({ name: repo.fullName, repo }));
}

function visibleGithubRowsOf(state: AddSessionPickerState): { name: string; repo: GithubRepo }[] {
  return filterRows(githubRowsOfferedOf(state), state.projectQuery);
}

function workspaceRepoPathsOf(state: AddSessionPickerState): string[] {
  const scannedPaths = new Set(state.scannedProjects.map((project) => project.path));
  return state.pickedRepoPaths.filter((repoPath) => scannedPaths.has(repoPath));
}

function issueNumberOf(query: string): number | null {
  const digits = /^#?([0-9]+)$/.exec(query.trim())?.[1];
  const issueNumber = Number(digits);
  return digits !== undefined && Number.isSafeInteger(issueNumber) && issueNumber >= 1 ? issueNumber : null;
}

function issueListedFirstPathOf(projectPick: AddSessionProjectPick): string | null {
  switch (projectPick.kind) {
    case 'project':
      return projectPick.row.path;
    case 'issue':
      return projectPick.listedFirstPath;
    default:
      return null;
  }
}

function issueProjectsOf(state: AddSessionPickerState): ScannedProject[] {
  const preferredPath = state.issueListedFirstPath;
  if (preferredPath === null) return [...state.scannedProjects];
  const preferred: ScannedProject[] = [];
  const rest: ScannedProject[] = [];
  for (const project of state.scannedProjects) {
    if (project.path === preferredPath) {
      preferred.push(project);
      continue;
    }
    rest.push(project);
  }
  return [...preferred, ...rest];
}

function rebuildRecentRows(state: AddSessionPickerState, liveSessions: readonly LiveSession[]): AddSessionPickerState {
  const recentRows = orderRecentRows(
    state.scannedProjects,
    state.rememberedPicks.agentByPath,
    liveSessions,
    (rememberedAgentId) => pickAgentIdForState(state, rememberedAgentId),
  );
  if (state.projectPick.kind !== 'project') return { ...state, recentRows };
  const pickedPath = state.projectPick.row.path;
  const refreshedRow = recentRows.find((row) => row.path === pickedPath) ?? null;
  if (!refreshedRow) return { ...state, recentRows };
  return { ...state, recentRows, projectPick: { kind: 'project', row: refreshedRow } };
}

export function createInitialAddSessionState(options: {
  isStudio: boolean;
  studioRepoDir: string | null;
}): AddSessionPickerState {
  return {
    isStudio: options.isStudio,
    rememberedPicks: emptyStartPicks(),
    tab: 'project',
    place: options.studioRepoDir !== null ? 'folder' : 'project',
    projectPick: NO_PROJECT_PICK,
    scannedProjects: [],
    recentRows: [],
    githubRepos: [],
    projectFolderNames: null,
    agentOptions: [],
    defaultAgentId: DEFAULT_AGENT_ID,
    selectedAgentId: NO_AGENT_ID,
    settingsState: 'loading',
    settingsLoadCount: 0,
    agentsLoadCount: 0,
    agentWarning: null,
    settingsWarning: null,
    permissions: { isSaneYoloInstalled: false, isSaneYoloSettingOn: true, skipsPermissionsByDefault: false },
    spawnGate: 'open',
    workState: { kind: 'idle' },
    agentListState: 'loading',
    operatorAccountChoice: null,
    agentModelCatalog: AgentModelCatalog.parse({ agents: [] }),
    operatorSetup: null,
    shownAccountValue: '',
    pickedRepoPaths: [],
    projectQuery: '',
    issueListedFirstPath: null,
    scanCount: 0,
    modelQuery: '',
    workspaceQuery: '',
    folderPath: options.studioRepoDir ?? '',
    errorText: '',
    scanState: { kind: 'idle' },
    isRepoRootsAdderShown: false,
  };
}

function projectPickTextOf(projectPick: AddSessionProjectPick): string | null {
  switch (projectPick.kind) {
    case 'none':
      return null;
    case 'project':
      return projectPick.row.name;
    case 'github':
      return lastPathSegment(projectPick.repo.fullName);
    case 'issue':
      return `${projectPick.project.name} #${projectPick.issueNumber}`;
  }
}

function projectTextOf(state: AddSessionPickerState): string | null {
  switch (state.place) {
    case 'project':
      return projectPickTextOf(state.projectPick);
    case 'workspace': {
      const repoCount = workspaceRepoPathsOf(state).length;
      return repoCount === 0 ? null : `${repoCount} ${repoCount === 1 ? 'repo' : 'repos'}`;
    }
    case 'folder':
      return lastPathSegment(state.folderPath.trim()) || null;
  }
}

function accountTextOf(state: AddSessionPickerState, accounts: readonly AgentAccountStatus[]): string | null {
  if (state.selectedAgentId === NO_AGENT_ID || isShellChosen(state)) return null;
  return pickableAccountsOf(accounts).find((account) => (account.accountId ?? '') === state.shownAccountValue)?.label ?? 'default';
}

function emptyTextOf(state: AddSessionPickerState, accounts: readonly AgentAccountStatus[]): string | null {
  if (state.tab === 'project') return null;
  if (state.selectedAgentId === NO_AGENT_ID) return 'Pick an agent first.';
  const isShell = isShellChosen(state);
  if (state.tab === 'account') {
    if (isShell) return 'Shell signs in to nothing.';
    return pickableAccountsOf(accounts).length === 0 ? 'This agent has one login.' : null;
  }
  if (isShell) return 'Shell runs no model.';
  if (!isModelPickable(state.agentModelCatalog, state.selectedAgentId)) return 'This agent lists no models.';
  if (state.tab === 'effort' && !hasModelEfforts(state.agentModelCatalog, shownSetupOf(state))) return 'This model has no effort setting.';
  return null;
}

function panelOf(state: AddSessionPickerState, emptyText: string | null): AddSessionPanelKind {
  if (emptyText !== null) return 'empty';
  return state.tab === 'project' ? state.place : state.tab;
}

export function addSessionDisplayOf(
  state: AddSessionPickerState,
  accounts: readonly AgentAccountStatus[],
  formatAccountSummary: (account: AgentAccountStatus | null) => string,
  hasPendingLaunch: boolean,
): AddSessionDisplay {
  const isBusy = state.workState.kind === 'busy' || hasPendingLaunch;
  const setup = shownSetupOf(state);
  const modelPickable = isModelPickable(state.agentModelCatalog, state.selectedAgentId);
  const permissionChoice = decidePermissions({
    isSaneYoloInstalled: state.permissions.isSaneYoloInstalled,
    isSaneYoloSettingOn: state.permissions.isSaneYoloSettingOn,
    isShell: isShellChosen(state),
  });
  const startAccount = accountForStartOf(state, accounts);
  const isSignedOut = startAccount?.login.state === 'signed-out' && startAccount.login.reason === null;
  const signedOutPrefix = startAccount?.accountId === null
    ? `${agentLabelOf(state, state.selectedAgentId)} is not signed in yet.`
    : formatAccountSummary(startAccount);
  const unprotectedHintText = state.permissions.skipsPermissionsByDefault ? UNPROTECTED_SKIPS_TEXT : UNPROTECTED_ASKS_TEXT;
  const emptyText = emptyTextOf(state, accounts);
  const isScanStatusShown = state.scanState.kind === 'busy' || state.scanState.kind === 'error';

  return {
    valueByTab: {
      project: projectTextOf(state),
      account: accountTextOf(state, accounts),
      model: modelPickable ? modelLabelOf(state.agentModelCatalog, setup) : null,
      effort: modelPickable && hasModelEfforts(state.agentModelCatalog, setup) ? effortOf(setup) ?? 'default' : null,
    },
    panel: panelOf(state, emptyText),
    emptyText,
    isPickingLocked: isBusy,
    confirmDisabled: state.spawnGate === 'blocked' || isBusy,
    unprotectedHintText: state.settingsState === 'loaded' && permissionChoice.isUnprotectedHintShown ? unprotectedHintText : null,
    signInHintText: isSignedOut ? `${signedOutPrefix} ${SIGN_IN_ON_START_TEXT}` : null,
    scanStatusTone: state.scanState.kind === 'busy' || state.scanState.kind === 'error' ? state.scanState.kind : null,
    scanStatusText: isScanStatusShown ? state.scanState.text : '',
    startStatusTone: isBusy ? 'busy' : null,
    startStatusText: state.workState.kind === 'busy' ? state.workState.statusText : (hasPendingLaunch ? 'Starting the session' : ''),
  };
}

export function agentSlotListboxOf(state: AddSessionPickerState): SlotListbox<AgentSlotOption> {
  return {
    options: state.agentOptions.map((option) => ({ key: option.id, id: option.id, label: option.label })),
    pickedKeys: [state.selectedAgentId],
  };
}

function accountKeyOf(accountValue: string): string {
  return `account:${accountValue}`;
}

export function accountSlotListboxOf(state: AddSessionPickerState, accounts: readonly AgentAccountStatus[]): SlotListbox<AccountSlotOption> {
  return {
    options: pickableAccountsOf(accounts).map((account) => {
      const value = account.accountId ?? '';
      return {
        key: accountKeyOf(value),
        value,
        label: account.label,
        metaText: account.login.state === 'signed-out' ? 'signed out' : null,
      };
    }),
    pickedKeys: [accountKeyOf(state.shownAccountValue)],
  };
}

export function modelSlotComboboxOf(state: AddSessionPickerState): SlotCombobox<ModelPickerOption> {
  const setup = shownSetupOf(state);
  return {
    sections: modelPickerSectionsOf(state.agentModelCatalog, state.selectedAgentId, setup, state.modelQuery),
    picked: pickedModelOptionOf(state.agentModelCatalog, state.selectedAgentId, setup),
  };
}

export function effortSlotListboxOf(state: AddSessionPickerState): ReturnType<typeof effortPickerOptionsOf> {
  return effortPickerOptionsOf(state.agentModelCatalog, shownSetupOf(state));
}

function projectOptionOf(row: RecentRow, nowMs: number): ProjectSlotOption {
  const counts: LiveCountBadge[] = [];
  if (row.runningCount > 0) counts.push({ count: row.runningCount, label: 'running', tone: 'running' });
  if (row.waitingCount > 0) counts.push({ count: row.waitingCount, label: 'waiting', tone: 'waiting' });
  const ageText = counts.length === 0 && row.lastActivityMs !== null ? formatRelativeAge(row.lastActivityMs, nowMs) : null;
  return { kind: 'project', key: row.path, name: row.name, row, counts, ageText };
}

function githubOptionOf(
  repo: GithubRepo,
  readCloneJob: (cloneUrl: string) => RepositoryCloneJob | null,
  formatCloneStatus: (job: RepositoryCloneJob | null) => string,
): ProjectSlotOption {
  const job = readCloneJob(repo.cloneUrl);
  const metaText = job === null ? (repo.isPrivate ? 'private' : '') : formatCloneStatus(job);
  return { kind: 'github', key: repo.cloneUrl, name: repo.fullName, repo, metaText };
}

function issueOptionOf(project: ScannedProject, issueNumber: number): ProjectSlotOption {
  return { kind: 'issue', key: `issue:${issueNumber}:${project.path}`, name: `Issue #${issueNumber} in ${project.name}`, project, issueNumber };
}

export function projectSlotComboboxOf(
  state: AddSessionPickerState,
  readCloneJob: (cloneUrl: string) => RepositoryCloneJob | null,
  formatCloneStatus: (job: RepositoryCloneJob | null) => string,
  nowMs: number,
): SlotCombobox<ProjectSlotOption> {
  const options: ProjectSlotOption[] = [];
  const issueNumber = issueNumberOf(state.projectQuery);
  if (issueNumber !== null) options.push(...issueProjectsOf(state).map((project) => issueOptionOf(project, issueNumber)));
  for (const row of filterRows(state.recentRows, state.projectQuery)) options.push(projectOptionOf(row, nowMs));
  const githubOptions = visibleGithubRowsOf(state).map(({ repo }) => githubOptionOf(repo, readCloneJob, formatCloneStatus));
  const pickedByKind: Record<AddSessionProjectPick['kind'], ProjectSlotOption | null> = {
    none: null,
    project: state.projectPick.kind === 'project' ? projectOptionOf(state.projectPick.row, nowMs) : null,
    issue: state.projectPick.kind === 'issue' ? issueOptionOf(state.projectPick.project, state.projectPick.issueNumber) : null,
    github: state.projectPick.kind === 'github' ? githubOptionOf(state.projectPick.repo, readCloneJob, formatCloneStatus) : null,
  };
  return {
    sections: [
      { key: 'section:projects', label: null, options },
      { key: 'group:GitHub', label: 'GitHub', options: githubOptions },
    ].filter((section) => section.options.length > 0),
    picked: pickedByKind[state.projectPick.kind],
  };
}

export function workspaceComboboxOf(state: AddSessionPickerState): WorkspaceCombobox {
  const repoOptions = state.scannedProjects.map((project): WorkspaceRepoOption => ({ key: project.path, name: project.name, path: project.path }));
  const listedOptions = filterRows(repoOptions, state.workspaceQuery);
  return {
    sections: listedOptions.length === 0 ? [] : [{ key: 'group:Repositories', label: null, options: listedOptions }],
    picked: repoOptions.filter((option) => state.pickedRepoPaths.includes(option.path)),
  };
}

export function applyOpenTab(state: AddSessionPickerState, tabValue: string): AddSessionPickerState {
  const openedTab = ADD_SESSION_TABS.find((tab) => tab.value === tabValue);
  return openedTab === undefined ? state : { ...state, tab: openedTab.value };
}

export function applyPickPlace(state: AddSessionPickerState, place: AddSessionPlace): AddSessionPickerState {
  return { ...state, place, errorText: '' };
}

function pickProject(state: AddSessionPickerState, projectPick: AddSessionProjectPick): AddSessionPickerState {
  return { ...state, projectPick, errorText: '' };
}

function pickIssue(state: AddSessionPickerState, project: ScannedProject, issueNumber: number): AddSessionPickerState {
  return pickProject(state, { kind: 'issue', project, issueNumber, listedFirstPath: issueListedFirstPathOf(state.projectPick) });
}

export function applyPickAgent(
  state: AddSessionPickerState,
  agentId: string,
  accountsForAgent: readonly AgentAccountStatus[],
): AddSessionPickerState {
  const withAgent: AddSessionPickerState = { ...state, selectedAgentId: agentId, errorText: '' };
  return { ...withAgent, shownAccountValue: resolveShownAccountValue(withAgent, accountsForAgent) };
}

export function applyPickAccount(
  state: AddSessionPickerState,
  accountValue: string,
  accountsForAgent: readonly AgentAccountStatus[],
): AddSessionPickerState {
  const withChoice: AddSessionPickerState = {
    ...state,
    operatorAccountChoice: { agentId: state.selectedAgentId, accountId: accountValue },
    errorText: '',
  };
  return { ...withChoice, shownAccountValue: resolveShownAccountValue(withChoice, accountsForAgent) };
}

export function applyAccountsChanged(
  state: AddSessionPickerState,
  accountsForAgent: readonly AgentAccountStatus[],
): AddSessionPickerState {
  const nextValue = resolveShownAccountValue(state, accountsForAgent);
  if (nextValue === state.shownAccountValue) return state;
  return { ...state, shownAccountValue: nextValue };
}

function pickSetup(state: AddSessionPickerState, operatorSetup: AgentSetup): AddSessionPickerState {
  return { ...state, operatorSetup, errorText: '' };
}

function pickListedModel(state: AddSessionPickerState, modelId: string): AddSessionPickerState {
  return pickSetup(state, setupAfterModelPick(state.agentModelCatalog, shownSetupOf(state), modelId));
}

function pickTypedModel(state: AddSessionPickerState, modelId: string): AddSessionPickerState {
  return pickSetup(state, setupAfterTypedPick(shownSetupOf(state), modelId));
}

export function applyPickEffort(state: AddSessionPickerState, effort: string | null): AddSessionPickerState {
  return pickSetup(state, withEffortChoice(shownSetupOf(state), effort));
}

export function applyPickModelOption(state: AddSessionPickerState, option: ModelPickerOption): AddSessionPickerState {
  return option.kind === 'typed' ? pickTypedModel(state, option.modelId) : pickListedModel(state, option.modelId);
}

export function applyPickProjectOption(state: AddSessionPickerState, option: ProjectSlotOption): AddSessionPickerState {
  switch (option.kind) {
    case 'issue':
      return pickIssue(state, option.project, option.issueNumber);
    case 'project':
      return pickProject(state, { kind: 'project', row: option.row });
    case 'github':
      return pickProject(state, { kind: 'github', repo: option.repo });
  }
}

export function applyToggleWorkspaceRepo(state: AddSessionPickerState, repoPath: string): AddSessionPickerState {
  const isPicked = state.pickedRepoPaths.includes(repoPath);
  const pickedRepoPaths = isPicked
    ? state.pickedRepoPaths.filter((candidate) => candidate !== repoPath)
    : [...state.pickedRepoPaths, repoPath];
  return { ...state, pickedRepoPaths, errorText: '' };
}

export function applyProjectFindInput(state: AddSessionPickerState, value: string): AddSessionPickerState {
  return { ...state, projectQuery: value, issueListedFirstPath: issueListedFirstPathOf(state.projectPick) };
}

export function applyModelFindInput(state: AddSessionPickerState, value: string): AddSessionPickerState {
  return { ...state, modelQuery: value };
}

export function applyWorkspaceFindInput(state: AddSessionPickerState, value: string): AddSessionPickerState {
  return { ...state, workspaceQuery: value };
}

export function applyFolderPathInput(state: AddSessionPickerState, value: string): AddSessionPickerState {
  if (state.folderPath === value) return state;
  return { ...state, folderPath: value };
}

function pickFirstFoundModel(state: AddSessionPickerState): AddSessionPickerState {
  const firstPick = firstModelPickOf(state.agentModelCatalog, state.selectedAgentId, state.modelQuery);
  switch (firstPick.kind) {
    case 'pick-listed':
      return pickListedModel(state, firstPick.modelId);
    case 'pick-typed':
      return pickTypedModel(state, firstPick.modelId);
    case 'none':
      return state;
  }
}

function pickFirstFoundProject(state: AddSessionPickerState): AddSessionPickerState {
  const issueNumber = issueNumberOf(state.projectQuery);
  const firstIssueProject = issueNumber === null ? undefined : issueProjectsOf(state)[0];
  if (issueNumber !== null && firstIssueProject) return pickIssue(state, firstIssueProject, issueNumber);
  const firstRow = filterRows(state.recentRows, state.projectQuery)[0];
  if (firstRow) return pickProject(state, { kind: 'project', row: firstRow });
  const firstGithub = visibleGithubRowsOf(state)[0];
  return firstGithub ? pickProject(state, { kind: 'github', repo: firstGithub.repo }) : state;
}

function isFirstMatchKeydown(query: string, key: string, isComposing: boolean, hasHighlightedOption: boolean): boolean {
  return key === 'Enter' && !isComposing && !hasHighlightedOption && query.trim() !== '';
}

export function applyProjectFindKeydown(state: AddSessionPickerState, key: string, isComposing: boolean, hasHighlightedOption: boolean): AddSessionPickerState {
  return isFirstMatchKeydown(state.projectQuery, key, isComposing, hasHighlightedOption) ? pickFirstFoundProject(state) : state;
}

export function applyModelFindKeydown(state: AddSessionPickerState, key: string, isComposing: boolean, hasHighlightedOption: boolean): AddSessionPickerState {
  return isFirstMatchKeydown(state.modelQuery, key, isComposing, hasHighlightedOption) ? pickFirstFoundModel(state) : state;
}

export function decidePathKeydown(key: string, isComposing: boolean): 'submit' | 'none' {
  if (isComposing || key === 'Process' || key !== 'Enter') return 'none';
  return 'submit';
}

export function beginRepoScan(state: AddSessionPickerState): { state: AddSessionPickerState; scanNumber: number } {
  const scanNumber = state.scanCount + 1;
  return { state: { ...state, scanCount: scanNumber, scanState: { kind: 'busy', text: 'Scanning your repository roots' } }, scanNumber };
}

export function applyRepoScanReply(
  state: AddSessionPickerState,
  scanNumber: number,
  message: ServerMessage,
  liveSessions: readonly LiveSession[],
): AddSessionPickerState {
  if (scanNumber !== state.scanCount) return state;
  if (message.type === 'repo-roots-scanned' && message.error) {
    return { ...state, scanState: { kind: 'error', text: `The project scan failed: ${message.error}` } };
  }
  const scannedProjects = scannedProjectsOf(message);
  const projectFolderNames = [...new Set(scannedProjects.map((project) => lastPathSegment(project.path).toLowerCase()))];
  const suggestions = message.type === 'repo-roots-scanned' ? (message.suggestions ?? []) : [];
  const scanState: AddSessionScanState = scannedProjects.length === 0
    ? { kind: 'empty', suggestions }
    : { kind: 'idle' };
  const isRepoRootsAdderShown = state.isRepoRootsAdderShown || scanState.kind === 'empty';
  return rebuildRecentRows({ ...state, scannedProjects, projectFolderNames, scanState, isRepoRootsAdderShown }, liveSessions);
}

export function applyRepoScanError(state: AddSessionPickerState, scanNumber: number, reasonText: string): AddSessionPickerState {
  if (scanNumber !== state.scanCount) return state;
  return { ...state, scanState: { kind: 'error', text: `The project scan failed: ${reasonText}` } };
}

export function applyStartPicksReply(
  state: AddSessionPickerState,
  message: ServerMessage,
  liveSessions: readonly LiveSession[],
): AddSessionPickerState {
  if (message.type !== 'start-picks') return state;
  return rebuildRecentRows({ ...state, rememberedPicks: message.picks }, liveSessions);
}

export function applyGithubReposReply(state: AddSessionPickerState, repos: readonly GithubRepo[]): AddSessionPickerState {
  return { ...state, githubRepos: repos };
}

export function beginAgentsLoad(state: AddSessionPickerState): { state: AddSessionPickerState; loadNumber: number } {
  const loadNumber = state.agentsLoadCount + 1;
  return { state: { ...state, agentsLoadCount: loadNumber }, loadNumber };
}

export function applyAgentsListed(
  state: AddSessionPickerState,
  loadNumber: number,
  message: ServerMessage,
  liveSessions: readonly LiveSession[],
  readAccounts: (agentId: string) => readonly AgentAccountStatus[],
): AddSessionPickerState {
  if (loadNumber !== state.agentsLoadCount) {
    return state;
  }
  const replyError = message.type !== 'agents-listed'
    ? (message.type === 'error' ? message.message : `unexpected reply ${message.type}`)
    : (typeof Reflect.get(message, 'error') === 'string' && String(Reflect.get(message, 'error')).length > 0
      ? String(Reflect.get(message, 'error'))
      : null);
  if (replyError !== null) {
    return applyAgentsLoadError(state, loadNumber, replyError);
  }
  const availability = decideAgentAvailability(message);
  const decision = decideAgentPicker(message.agents);
  const nextAgentId = decision.options.some((option) => option.id === state.selectedAgentId)
    ? state.selectedAgentId
    : NO_AGENT_ID;
  const withAgents: AddSessionPickerState = {
    ...state,
    spawnGate: availability.canSpawn ? 'open' : 'blocked',
    agentWarning: availability.canSpawn ? null : { text: availability.guidance, id: 'add-session-agent-guidance' },
    agentOptions: decision.options,
    defaultAgentId: decision.selectedId,
    agentListState: 'settled',
    selectedAgentId: nextAgentId,
    errorText: nextAgentId !== state.selectedAgentId ? '' : state.errorText,
  };
  const withAccount: AddSessionPickerState = {
    ...withAgents,
    shownAccountValue: resolveShownAccountValue(withAgents, readAccounts(nextAgentId)),
  };
  return rebuildRecentRows(withAccount, liveSessions);
}

export function applyAgentsLoadError(
  state: AddSessionPickerState,
  loadNumber: number,
  reasonText: string,
): AddSessionPickerState {
  if (loadNumber !== state.agentsLoadCount || state.agentListState === 'settled') {
    return state;
  }
  return {
    ...state,
    agentListState: 'settled',
    agentWarning: {
      text: `Could not load the agent list (${reasonText}), so the session uses the default agent.`,
      id: null,
    },
  };
}

export function beginSettingsLoad(state: AddSessionPickerState): { state: AddSessionPickerState; loadNumber: number } {
  const loadNumber = state.settingsLoadCount + 1;
  return { state: { ...state, settingsState: 'loading', settingsLoadCount: loadNumber }, loadNumber };
}

function applySettingsObject(state: AddSessionPickerState, settings: unknown): AddSessionPickerState {
  const parsedCatalog = AgentModelCatalog.safeParse(
    typeof settings === 'object' && settings !== null ? Reflect.get(settings, 'agentModels') : undefined,
  );
  return {
    ...state,
    permissions: {
      isSaneYoloInstalled: isSaneYoloAvailable(settings),
      isSaneYoloSettingOn: settingFlag(settings, 'saneYolo') !== false,
      skipsPermissionsByDefault: settingFlag(settings, 'skipPermissionsByDefault') === true,
    },
    agentModelCatalog: parsedCatalog.success ? parsedCatalog.data : state.agentModelCatalog,
    settingsState: 'loaded',
    settingsWarning: null,
  };
}

export function applySettingsMessage(
  state: AddSessionPickerState,
  loadNumber: number,
  message: ServerMessage,
): AddSessionPickerState {
  if (loadNumber !== state.settingsLoadCount) return state;
  if (message.type === 'settings-error' || message.type === 'error') {
    return {
      ...state,
      settingsState: 'failed',
      settingsWarning: `Could not load your settings (${message.message}), so the session follows your machine permission setting.`,
    };
  }
  if (message.type !== 'settings') return state;
  return applySettingsObject(state, message.settings);
}

export function applySettingsLoadError(
  state: AddSessionPickerState,
  loadNumber: number,
  reasonText: string,
): AddSessionPickerState {
  if (loadNumber !== state.settingsLoadCount) return state;
  return {
    ...state,
    settingsState: 'failed',
    settingsWarning: `Could not load your settings (${reasonText}), so the session follows your machine permission setting.`,
  };
}

export function applyLiveSettingsPayload(state: AddSessionPickerState, payload: unknown): AddSessionPickerState {
  return applySettingsObject({ ...state, settingsLoadCount: state.settingsLoadCount + 1 }, payload);
}

export function applyWorkBusy(state: AddSessionPickerState, statusText: string): AddSessionPickerState {
  return { ...state, workState: { kind: 'busy', statusText } };
}

export function applyWorkIdle(state: AddSessionPickerState, errorText?: string): AddSessionPickerState {
  if (errorText === undefined) return { ...state, workState: { kind: 'idle' } };
  return { ...state, workState: { kind: 'idle' }, errorText };
}

function buildSharedStartFields(
  state: AddSessionPickerState,
  accounts: readonly AgentAccountStatus[],
): Record<string, unknown> {
  const permissionFields = state.settingsState !== 'loaded'
    ? { dangerouslySkipPermissions: false }
    : decidePermissions({
      isSaneYoloInstalled: state.permissions.isSaneYoloInstalled,
      isSaneYoloSettingOn: state.permissions.isSaneYoloSettingOn,
      isShell: isShellChosen(state),
    }).fields;
  const shared: Record<string, unknown> = { ...permissionFields };
  if (state.selectedAgentId !== NO_AGENT_ID) shared.agent = state.selectedAgentId;
  if (pickableAccountsOf(accounts).length > 1) {
    shared.accountId = state.shownAccountValue === '' ? null : state.shownAccountValue;
  }
  const setup = setupForStartOf(state);
  if (setup !== null) shared.setup = setup;
  return shared;
}

type StartDeps = {
  readonly accounts: readonly AgentAccountStatus[];
  readonly readCloneJob: (cloneUrl: string) => RepositoryCloneJob | null;
  readonly suggestName: (base: string) => string;
  readonly defaultTimeoutMs: number;
  readonly hasPendingLaunch: boolean;
};

function startBlockerOf(state: AddSessionPickerState): string | null {
  if (state.selectedAgentId === NO_AGENT_ID) {
    if (state.agentListState === 'loading') return 'The agent list is still loading.';
    if (state.agentOptions.length > 0) return 'Pick an agent.';
  }
  const isShell = isShellChosen(state);
  switch (state.place) {
    case 'project':
      if (state.projectPick.kind === 'none') return 'Pick a project.';
      return isShell && state.projectPick.kind === 'issue' ? 'A shell cannot open an issue. Pick a project or another agent.' : null;
    case 'workspace':
      if (isShell) return 'A shell runs in one folder. Pick one project or another agent.';
      return workspaceRepoPathsOf(state).length < 2 ? 'Pick at least two repositories.' : null;
    case 'folder':
      return state.folderPath.trim() === '' && !isShell ? 'Enter a folder path.' : null;
  }
}

function startIn(state: AddSessionPickerState, deps: StartDeps, nameBase: string, location: { path: string; repos?: readonly string[] }): StartSubmissionDecision {
  return {
    kind: 'request',
    state,
    request: {
      requestType: 'add-session',
      message: { ...buildSharedStartFields(state, deps.accounts), name: deps.suggestName(sessionNameBase(nameBase)), ...location },
      timeoutMs: deps.defaultTimeoutMs,
    },
  };
}

function startFromProjectPick(state: AddSessionPickerState, deps: StartDeps): StartSubmissionDecision {
  const { projectPick } = state;
  switch (projectPick.kind) {
    case 'none':
      return { kind: 'noop' };
    case 'project':
      return startIn(state, deps, projectPick.row.name, { path: projectPick.row.path });
    case 'issue':
      return {
        kind: 'request',
        state,
        request: {
          requestType: 'open-issue-session',
          message: { ...buildSharedStartFields(state, deps.accounts), path: projectPick.project.path, issueNumber: projectPick.issueNumber },
          timeoutMs: ISSUE_REPLY_TIMEOUT_MS,
        },
      };
    case 'github': {
      const cloneJob = deps.readCloneJob(projectPick.repo.cloneUrl);
      if (cloneJob?.state !== 'done') return { kind: 'clone-then-submit', state, repo: projectPick.repo };
      if (!cloneJob.path) return { kind: 'error', state: { ...state, errorText: 'The clone has no folder yet.' } };
      return startIn(state, deps, lastPathSegment(projectPick.repo.fullName), { path: cloneJob.path });
    }
  }
}

export function buildStartSubmission(state: AddSessionPickerState, deps: StartDeps): StartSubmissionDecision {
  if (state.spawnGate === 'blocked' || state.workState.kind === 'busy' || deps.hasPendingLaunch) return { kind: 'noop' };
  const cleared: AddSessionPickerState = { ...state, errorText: '' };
  const blocker = startBlockerOf(cleared);
  if (blocker !== null) return { kind: 'error', state: { ...cleared, errorText: blocker } };
  switch (cleared.place) {
    case 'project':
      return startFromProjectPick(cleared, deps);
    case 'workspace': {
      const repos = workspaceRepoPathsOf(cleared);
      return startIn(cleared, deps, lastPathSegment(repos[0]), { path: repos[0], repos });
    }
    case 'folder': {
      const folderPath = cleared.folderPath.trim();
      return startIn(cleared, deps, folderPath ? lastPathSegment(folderPath) : SHELL_AGENT_ID, { path: folderPath });
    }
  }
}

export function buildPackLaunchSubmission(
  state: AddSessionPickerState,
  pack: string,
  launcherId: string,
  defaultTimeoutMs: number,
  hasPendingLaunch: boolean,
): StartSubmissionDecision {
  if (state.spawnGate === 'blocked' || state.workState.kind === 'busy' || hasPendingLaunch) return { kind: 'noop' };
  return {
    kind: 'request',
    state: { ...state, errorText: '' },
    request: {
      requestType: 'pack-launch',
      message: { pack, launcherId },
      timeoutMs: defaultTimeoutMs,
    },
  };
}

export function decideActionOutcome(
  outcome: { readonly ok: true; readonly reply: ServerMessage } | { readonly ok: false; readonly error: Error },
  formatRefusal: (reply: ServerMessage) => string,
): AddSessionActionOutcomeDecision {
  if (outcome.ok && outcome.reply.type === 'add-session-result' && outcome.reply.ok) {
    return { kind: 'started', sessionId: outcome.reply.sessionId ?? null };
  }
  if (!outcome.ok) {
    return { kind: 'refused', errorText: outcome.error.message };
  }
  return { kind: 'refused', errorText: formatRefusal(outcome.reply) };
}

export function decideCloneJobProgress(
  repoFullName: string,
  job: RepositoryCloneJob | null,
  isUnsettled: boolean,
  statusText: string,
): { readonly kind: 'busy'; readonly statusText: string } | { readonly kind: 'done' } | { readonly kind: 'failed'; readonly errorText: string } {
  if (isUnsettled) return { kind: 'busy', statusText: `Cloning ${repoFullName}: ${statusText}` };
  if (job?.state === 'done') return { kind: 'done' };
  return { kind: 'failed', errorText: `${repoFullName} was not cloned: ${statusText}` };
}
