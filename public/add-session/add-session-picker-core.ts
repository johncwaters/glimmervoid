import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import { AgentModelCatalog } from '#shared/contracts/agent-models.ts';
import type { AgentSetup, ModelSelection } from '#shared/contracts/agent-models.ts';
import type { ServerMessage, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { RepositoryCloneJob } from '#shared/contracts/control/settings-messages.ts';
import type { StartPicks } from '#shared/contracts/start-picks.ts';
import { elapsedText } from '#shared/display-text.ts';
import { decidePermissions } from '#shared/session-permissions.ts';
import { emptyStartPicks, recentModelsFor, rememberedSelectionFor } from '#shared/start-picks-core.ts';
import { filterRows, lastPathSegment, orderRecentRows, sessionNameBase } from '../add-session-core.ts';
import type { LiveSession, RecentRow, ScannedProject } from '../add-session-core.ts';
import { configuredSetup, defaultSetup, effortOf, effortsOf, modelsOf, withEffortChoice } from '../agent-setup-core.ts';
import {
  effortPickerOptionsOf,
  hasModelEfforts,
  modelLabelOf,
  modelListViewOf,
  setupAfterModelPick,
  setupAfterTypedPick,
} from './model-picker-core.ts';
import type { ModelListView, ModelPickerOption } from './model-picker-core.ts';
import type { OptionSection } from '../ui/combobox-core.ts';
import { DEFAULT_AGENT_ID, SHELL_AGENT_ID, decideAgentAvailability, decideAgentPicker } from '../session-card/agent-core.ts';
import { perMachineResetFields, reconcileTargetAfterMachineScan } from './machine-preserve-core.ts';

export type GithubRepo = ServerMessageOf<'github-repos-listed'>['repos'][number];
type RepoRootSuggestion = NonNullable<ServerMessageOf<'repo-roots-scanned'>['suggestions']>[number];
export type AddSessionSlot = 'agent' | 'account' | 'model' | 'project';
type QueriedSlot = 'project' | 'model';
type AddSessionView = AddSessionSlot | 'effort';

type AddSessionTarget =
  | { readonly kind: 'none' }
  | { readonly kind: 'project'; readonly row: RecentRow }
  | { readonly kind: 'github'; readonly repo: GithubRepo }
  | { readonly kind: 'issue'; readonly project: ScannedProject; readonly issueNumber: number; readonly listedFirstPath: string | null }
  | { readonly kind: 'workspace' }
  | { readonly kind: 'folder' };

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

interface AddSessionPickerState {
  readonly isHomeMachine: boolean;
  readonly rememberedPicks: StartPicks;
  readonly target: AddSessionTarget;
  readonly scannedProjects: readonly ScannedProject[];
  readonly recentRows: readonly RecentRow[];
  readonly githubRepos: readonly GithubRepo[] | null;
  readonly projectFolderNames: readonly string[] | null;
  readonly agentOptions: readonly { readonly id: string; readonly label: string }[];
  readonly defaultAgentId: string;
  readonly selectedAgentId: string;
  readonly settingsState: 'loading' | 'loaded' | 'failed';
  readonly settingsLoadCount: number;
  readonly agentsLoadCount: number;
  readonly scanCount: number;
  readonly issueListedFirstPath: string | null;
  readonly agentWarning: { readonly text: string; readonly id: string | null } | null;
  readonly settingsWarning: string | null;
  readonly permissions: PermissionSettings;
  readonly spawnGate: 'open' | 'blocked';
  readonly workState: AddSessionWorkState;
  readonly agentListState: 'loading' | 'settled';
  readonly view: AddSessionView;
  readonly operatorAccountChoice: { readonly agentId: string; readonly accountId: string } | null;
  readonly agentModelCatalog: AgentModelCatalog;
  readonly operatorSetup: AgentSetup | null;
  readonly shownAccountValue: string;
  readonly pickedRepoPaths: readonly string[];
  readonly queryBySlot: { readonly project: string; readonly model: string };
  readonly workspaceQuery: string;
  readonly folderPath: string;
  readonly errorText: string;
  readonly scanState: AddSessionScanState;
}

type AddSessionFocusTarget = 'none' | 'dialog' | 'find' | 'selected-row' | 'workspace-find' | 'path' | 'confirm';

export interface AddSessionTransition {
  readonly state: AddSessionPickerState;
  readonly postAction: 'none' | 'focus' | 'focus-start';
}

interface AddSessionDisplay {
  readonly agentWordText: string;
  readonly agentWordPlaceholder: 'true' | 'false';
  readonly agentWordDisabled: boolean;
  readonly agentMarkId: string | null;
  readonly agentMarkLabel: string | null;
  readonly accountWordShown: boolean;
  readonly accountWordText: string;
  readonly accountWordPlaceholder: 'true' | 'false';
  readonly accountWordDisabled: boolean;
  readonly modelWordText: string;
  readonly modelWordPlaceholder: 'true' | 'false';
  readonly modelWordDisabled: boolean;
  readonly repoWordText: string;
  readonly repoWordPlaceholder: 'true' | 'false';
  readonly repoWordDisabled: boolean;
  readonly expandedBySlot: Readonly<Record<AddSessionSlot, 'true' | 'false'>>;
  readonly pickHidden: boolean;
  readonly pickDataSlot: AddSessionView | undefined;
  readonly slotTitle: string;
  readonly listAriaLabel: string;
  readonly findPlaceholder: string;
  readonly workspaceHidden: boolean;
  readonly folderHidden: boolean;
  readonly isPickingLocked: boolean;
  readonly confirmDisabled: boolean;
  readonly unprotectedHintHidden: boolean;
  readonly unprotectedHintText: string;
  readonly signInHintHidden: boolean;
  readonly signInHintText: string;
  readonly scanAgainHidden: boolean;
  readonly scanAgainDisabled: boolean;
  readonly repoRootsHidden: boolean;
  readonly scanStatusTone: 'busy' | 'error' | null;
  readonly scanStatusText: string;
  readonly scanStatusClassName: string;
  readonly scanStatusHidden: boolean;
  readonly startStatusTone: 'busy' | null;
  readonly startStatusText: string;
  readonly startStatusClassName: string;
  readonly startStatusHidden: boolean;
}

interface LiveCountBadge {
  readonly count: number;
  readonly label: string;
  readonly tone: 'running' | 'waiting';
}

export type ProjectSlotOption =
  | { readonly kind: 'issue'; readonly key: string; readonly name: string; readonly project: ScannedProject; readonly issueNumber: number }
  | { readonly kind: 'project'; readonly key: string; readonly name: string; readonly row: RecentRow; readonly counts: readonly LiveCountBadge[]; readonly ageText: string | null }
  | { readonly kind: 'choice'; readonly key: string; readonly name: string; readonly choice: 'workspace' | 'folder' }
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
const ADD_SESSION_SLOTS: readonly AddSessionSlot[] = ['agent', 'account', 'model', 'project'];
const FIND_PLACEHOLDER_BY_SLOT: Readonly<Record<QueriedSlot, string>> = {
  project: 'Find a project, or #128 for an issue',
  model: 'Find or type a model',
};
const LIST_LABEL_BY_SLOT: Readonly<Record<AddSessionSlot, string>> = {
  agent: 'Agents',
  account: 'Accounts',
  model: 'Models',
  project: 'Projects',
};
const NO_TARGET: AddSessionTarget = { kind: 'none' };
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

function isSlotEmpty(state: AddSessionPickerState, slot: AddSessionSlot): boolean {
  if (slot === 'agent') {
    return state.selectedAgentId === NO_AGENT_ID && (state.agentListState !== 'settled' || state.agentOptions.length > 0);
  }
  if (slot === 'project') return state.target.kind === 'none';
  return false;
}

function firstEmptySlotOf(state: AddSessionPickerState): AddSessionSlot | null {
  return ADD_SESSION_SLOTS.find((slot) => isSlotEmpty(state, slot)) ?? null;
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

function slotOfView(view: AddSessionView): AddSessionSlot {
  return view === 'effort' ? 'model' : view;
}

function isSentenceComplete(state: AddSessionPickerState): boolean {
  return firstEmptySlotOf(state) === null && state.target.kind !== 'workspace' && state.target.kind !== 'folder';
}

function advanceTransition(state: AddSessionPickerState): AddSessionTransition {
  const nextState: AddSessionPickerState = { ...state, view: firstEmptySlotOf(state) ?? 'project', errorText: '' };
  return refocusTransition(nextState);
}

export function refocusTransition(state: AddSessionPickerState): AddSessionTransition {
  return { state, postAction: state.view === 'project' && isSentenceComplete(state) ? 'focus-start' : 'focus' };
}

function targetForAgent(target: AddSessionTarget, agentId: string): AddSessionTarget {
  const needsAgent = target.kind === 'workspace' || target.kind === 'issue';
  return agentId === SHELL_AGENT_ID && needsAgent ? NO_TARGET : target;
}

function githubRowsOfferedOf(state: AddSessionPickerState): { name: string; repo: GithubRepo }[] {
  if (state.projectFolderNames === null || state.githubRepos === null) return [];
  const folderNameSet = new Set(state.projectFolderNames);
  return state.githubRepos
    .filter((repo) => !folderNameSet.has(repoFolderNameOf(repo)))
    .map((repo) => ({ name: repo.fullName, repo }));
}

function visibleGithubRowsOf(state: AddSessionPickerState): { name: string; repo: GithubRepo }[] {
  return filterRows(githubRowsOfferedOf(state), state.queryBySlot.project);
}

function partitionWorkspaceProjects(
  projects: readonly ScannedProject[],
  pickedPaths: readonly string[],
  query: string,
): { picked: ScannedProject[]; others: ScannedProject[] } {
  const projectByPath = new Map<string, ScannedProject>();
  for (const project of projects) {
    if (!projectByPath.has(project.path)) projectByPath.set(project.path, project);
  }
  const pickedSet = new Set<string>();
  const picked: ScannedProject[] = [];
  for (const pickedPath of pickedPaths) {
    const match = projectByPath.get(pickedPath);
    if (!match || pickedSet.has(pickedPath)) continue;
    pickedSet.add(pickedPath);
    picked.push(match);
  }
  const unpicked = projects.filter((project) => !pickedSet.has(project.path));
  return { picked, others: filterRows(unpicked, query) };
}

function issueNumberOf(query: string): number | null {
  const digits = /^#?([0-9]+)$/.exec(query.trim())?.[1];
  const issueNumber = Number(digits);
  return digits !== undefined && Number.isSafeInteger(issueNumber) && issueNumber >= 1 ? issueNumber : null;
}

function issueListedFirstPathOf(target: AddSessionTarget): string | null {
  switch (target.kind) {
    case 'project':
      return target.row.path;
    case 'issue':
      return target.listedFirstPath;
    default:
      return null;
  }
}

function issueProjectsOf(state: AddSessionPickerState): ScannedProject[] {
  if (isShellChosen(state)) return [];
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
  const recentRows = orderRecentRows(state.scannedProjects, state.rememberedPicks.agentByPath, liveSessions, (id) => pickAgentIdForState(state, id));
  const pickedPath = state.target.kind === 'project' ? state.target.row.path : null;
  const refreshedRow = pickedPath === null ? null : recentRows.find((row) => row.path === pickedPath) ?? null;
  return refreshedRow ? { ...state, recentRows, target: { kind: 'project', row: refreshedRow }, errorText: '' } : { ...state, recentRows };
}

function settleAgentList(state: AddSessionPickerState, isFocusAdrift: boolean): AddSessionTransition {
  const hasNoAgentToPick = state.agentOptions.length === 0;
  const isViewOfLostAgent = state.selectedAgentId === NO_AGENT_ID && state.view !== 'agent' && state.view !== 'project';
  const isAgentViewEmpty = state.view === 'agent' && hasNoAgentToPick;
  const view: AddSessionView = isViewOfLostAgent || isAgentViewEmpty ? (firstEmptySlotOf(state) ?? 'project') : state.view;
  const nextState: AddSessionPickerState = { ...state, view };
  return { state: nextState, postAction: isFocusAdrift || view !== state.view ? 'focus' : 'none' };
}

export function createInitialAddSessionState(): AddSessionPickerState {
  return {
    isHomeMachine: true,
    rememberedPicks: emptyStartPicks(),
    target: NO_TARGET,
    scannedProjects: [],
    recentRows: [],
    githubRepos: null,
    projectFolderNames: null,
    agentOptions: [],
    defaultAgentId: DEFAULT_AGENT_ID,
    selectedAgentId: NO_AGENT_ID,
    settingsState: 'loading',
    settingsLoadCount: 0,
    agentsLoadCount: 0,
    scanCount: 0,
    issueListedFirstPath: null,
    agentWarning: null,
    settingsWarning: null,
    permissions: { isSaneYoloInstalled: false, isSaneYoloSettingOn: true, skipsPermissionsByDefault: false },
    spawnGate: 'open',
    workState: { kind: 'idle' },
    agentListState: 'loading',
    view: 'agent',
    operatorAccountChoice: null,
    agentModelCatalog: AgentModelCatalog.parse({ agents: [] }),
    operatorSetup: null,
    shownAccountValue: '',
    pickedRepoPaths: [],
    queryBySlot: { project: '', model: '' },
    workspaceQuery: '',
    folderPath: '',
    errorText: '',
    scanState: { kind: 'idle' },
  };
}

export function addSessionDisplayOf(
  state: AddSessionPickerState,
  accounts: readonly AgentAccountStatus[],
  formatAccountSummary: (account: AgentAccountStatus | null) => string,
  hasPendingLaunch: boolean,
): AddSessionDisplay {
  const isBusy = state.workState.kind === 'busy' || hasPendingLaunch;
  const startStatusText = state.workState.kind === 'busy'
    ? state.workState.statusText
    : (hasPendingLaunch ? 'Starting the session' : '');
  const isShell = isShellChosen(state);
  const agentLabel = agentLabelOf(state, state.selectedAgentId);
  const pickableAccounts = pickableAccountsOf(accounts);
  const accountPickable = pickableAccounts.length > 1;
  const modelPickable = isModelPickable(state.agentModelCatalog, state.selectedAgentId);
  const setup = shownSetupOf(state);
  const modelEffort = effortsOf(state.agentModelCatalog, setup).length === 0 ? null : effortOf(setup);
  const modelText = !modelPickable
    ? (state.selectedAgentId === NO_AGENT_ID ? 'a model' : 'no model')
    : (modelEffort === null ? modelLabelOf(state.agentModelCatalog, setup) : `${modelLabelOf(state.agentModelCatalog, setup)} ${modelEffort}`);
  const accountText = accountPickable
    ? (pickableAccounts.find((account) => (account.accountId ?? '') === state.shownAccountValue)?.label ?? pickableAccounts[0]?.label ?? '')
    : '';
  const repoWordByKind: Record<AddSessionTarget['kind'], string> = {
    none: 'a project',
    project: state.target.kind === 'project' ? state.target.row.name : '',
    github: state.target.kind === 'github' ? lastPathSegment(state.target.repo.fullName) : '',
    issue: state.target.kind === 'issue' ? `${state.target.project.name} #${state.target.issueNumber}` : '',
    workspace: 'several repos',
    folder: lastPathSegment(state.folderPath.trim()) || 'a folder',
  };
  const permissionChoice = decidePermissions({
    isSaneYoloInstalled: state.permissions.isSaneYoloInstalled,
    isSaneYoloSettingOn: state.permissions.isSaneYoloSettingOn,
    isShell,
  });
  const startAccount = accountForStartOf(state, accounts);
  const isSignedOut = startAccount?.login.state === 'signed-out' && startAccount.login.reason === null;
  const signedOutPrefix = startAccount?.accountId === null
    ? `${agentLabel} is not signed in yet.`
    : formatAccountSummary(startAccount);
  const openSlot = slotOfView(state.view);
  const slotTitle = state.view === 'effort'
    ? `${modelLabelOf(state.agentModelCatalog, setup)} effort`
    : LIST_LABEL_BY_SLOT[openSlot];
  const isWorkspacePanelShown = state.view === 'project' && state.target.kind === 'workspace';
  const isFolderPanelShown = state.view === 'project' && state.target.kind === 'folder';
  const isPickHidden = isWorkspacePanelShown || isFolderPanelShown;
  const findSlot: QueriedSlot = openSlot === 'model' ? 'model' : 'project';

  return {
    agentWordText: agentLabel ?? 'an agent',
    agentWordPlaceholder: state.selectedAgentId === NO_AGENT_ID ? 'true' : 'false',
    agentWordDisabled: isBusy,
    agentMarkId: state.selectedAgentId === NO_AGENT_ID ? null : state.selectedAgentId,
    agentMarkLabel: agentLabel,
    accountWordShown: accountPickable,
    accountWordText: accountText,
    accountWordPlaceholder: 'false',
    accountWordDisabled: isBusy || !accountPickable,
    modelWordText: modelText,
    modelWordPlaceholder: modelPickable ? 'false' : 'true',
    modelWordDisabled: isBusy || !modelPickable,
    repoWordText: repoWordByKind[state.target.kind],
    repoWordPlaceholder: state.target.kind === 'none' ? 'true' : 'false',
    repoWordDisabled: isBusy,
    expandedBySlot: {
      agent: openSlot === 'agent' ? 'true' : 'false',
      account: openSlot === 'account' ? 'true' : 'false',
      model: openSlot === 'model' ? 'true' : 'false',
      project: openSlot === 'project' ? 'true' : 'false',
    },
    pickHidden: isPickHidden,
    pickDataSlot: isPickHidden ? undefined : state.view,
    slotTitle,
    listAriaLabel: LIST_LABEL_BY_SLOT[openSlot],
    findPlaceholder: FIND_PLACEHOLDER_BY_SLOT[findSlot],
    workspaceHidden: !isWorkspacePanelShown,
    folderHidden: !isFolderPanelShown,
    isPickingLocked: isBusy,
    confirmDisabled: state.spawnGate === 'blocked' || isBusy,
    unprotectedHintHidden: state.errorText !== '' || state.settingsState !== 'loaded' || !permissionChoice.isUnprotectedHintShown,
    unprotectedHintText: state.permissions.skipsPermissionsByDefault ? UNPROTECTED_SKIPS_TEXT : UNPROTECTED_ASKS_TEXT,
    signInHintHidden: state.errorText !== '' || !isSignedOut,
    signInHintText: isSignedOut ? `${signedOutPrefix} ${SIGN_IN_ON_START_TEXT}` : '',
    scanAgainHidden: state.scanState.kind !== 'error',
    scanAgainDisabled: state.scanState.kind === 'busy',
    repoRootsHidden: state.scanState.kind !== 'empty',
    scanStatusTone: state.scanState.kind === 'busy' || state.scanState.kind === 'error' ? state.scanState.kind : null,
    scanStatusText: state.scanState.kind === 'busy' || state.scanState.kind === 'error' ? state.scanState.text : '',
    scanStatusClassName: state.scanState.kind === 'busy'
      ? 'dialog-hint text-meta text-text-muted'
      : state.scanState.kind === 'error'
        ? 'dialog-hint text-meta text-state-failed'
        : 'dialog-hint',
    scanStatusHidden: state.scanState.kind !== 'busy' && state.scanState.kind !== 'error',
    startStatusTone: isBusy ? 'busy' : null,
    startStatusText,
    startStatusClassName: isBusy ? 'dialog-hint text-meta text-text-muted' : 'dialog-hint',
    startStatusHidden: !isBusy,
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

export function modelSlotViewOf(state: AddSessionPickerState): ModelListView {
  return modelListViewOf(state.agentModelCatalog, shownSetupOf(state), state.queryBySlot.model, recentModelsFor(state.rememberedPicks, state.selectedAgentId));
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
  const issueNumber = issueNumberOf(state.queryBySlot.project);
  const options = issueNumber === null ? [] : issueProjectsOf(state).map((project) => issueOptionOf(project, issueNumber));
  for (const row of filterRows(state.recentRows, state.queryBySlot.project)) options.push(projectOptionOf(row, nowMs));
  const githubOptions = visibleGithubRowsOf(state).map(({ repo }) => githubOptionOf(repo, readCloneJob, formatCloneStatus));
  const missLabel = state.githubRepos === null ? 'No matching local projects' : 'No matching projects';
  const hasNoMatches = state.projectFolderNames !== null && (state.scanState.kind === 'idle' || state.scanState.kind === 'empty')
    && state.queryBySlot.project.trim() !== '' && options.length === 0 && githubOptions.length === 0;
  if (!isShellChosen(state) && state.scannedProjects.length >= 2) {
    options.push({ kind: 'choice', key: 'Several repos', name: 'Several repos', choice: 'workspace' });
  }
  options.push({ kind: 'choice', key: 'Any folder', name: 'Any folder', choice: 'folder' });
  const pickedByKind: Record<AddSessionTarget['kind'], ProjectSlotOption | null> = {
    none: null, workspace: null, folder: null,
    project: state.target.kind === 'project' ? projectOptionOf(state.target.row, nowMs) : null,
    issue: state.target.kind === 'issue' ? issueOptionOf(state.target.project, state.target.issueNumber) : null,
    github: state.target.kind === 'github' ? githubOptionOf(state.target.repo, readCloneJob, formatCloneStatus) : null,
  };
  return {
    sections: [
      { key: 'section:projects', label: hasNoMatches ? missLabel : null, options },
      { key: 'group:GitHub', label: 'GitHub', options: githubOptions },
    ].filter((section) => section.options.length > 0),
    picked: pickedByKind[state.target.kind],
  };
}

export function workspaceComboboxOf(state: AddSessionPickerState): WorkspaceCombobox {
  const { picked, others } = partitionWorkspaceProjects(state.scannedProjects, state.pickedRepoPaths, state.workspaceQuery);
  const repoOptionOf = (project: ScannedProject): WorkspaceRepoOption => ({ key: project.path, name: project.name, path: project.path });
  const pickedOptions = picked.map(repoOptionOf);
  const otherOptions = others.map(repoOptionOf);
  if (pickedOptions.length === 0) {
    return { sections: [{ key: 'group:Repositories', label: null, options: otherOptions }], picked: [] };
  }
  return {
    sections: [
      { key: 'group:Picked', label: 'Picked', options: pickedOptions },
      { key: 'group:Repositories', label: 'Repositories', options: otherOptions },
    ],
    picked: pickedOptions,
  };
}

export function applyReopenSlot(state: AddSessionPickerState, slot: AddSessionSlot): AddSessionTransition {
  return { state: { ...state, view: slot }, postAction: 'focus' };
}

function pickTarget(state: AddSessionPickerState, target: AddSessionTarget): AddSessionTransition {
  return advanceTransition({ ...state, target });
}

function pickIssue(state: AddSessionPickerState, project: ScannedProject, issueNumber: number): AddSessionTransition {
  return pickTarget(state, { kind: 'issue', project, issueNumber, listedFirstPath: issueListedFirstPathOf(state.target) });
}

function applyPickGithub(state: AddSessionPickerState, repo: GithubRepo): AddSessionTransition {
  return pickTarget(state, { kind: 'github', repo });
}

export function applyPickAgent(
  state: AddSessionPickerState,
  agentId: string,
  accountsForAgent: readonly AgentAccountStatus[],
): AddSessionTransition {
  const withAgent: AddSessionPickerState = {
    ...state,
    selectedAgentId: agentId,
    target: targetForAgent(state.target, agentId),
    queryBySlot: { ...state.queryBySlot, model: '' },
  };
  return advanceTransition({ ...withAgent, shownAccountValue: resolveShownAccountValue(withAgent, accountsForAgent) });
}

export function applyPickAccount(
  state: AddSessionPickerState,
  accountValue: string,
  accountsForAgent: readonly AgentAccountStatus[],
): AddSessionTransition {
  const withChoice: AddSessionPickerState = {
    ...state,
    operatorAccountChoice: { agentId: state.selectedAgentId, accountId: accountValue },
  };
  const nextState: AddSessionPickerState = {
    ...withChoice,
    shownAccountValue: resolveShownAccountValue(withChoice, accountsForAgent),
  };
  return advanceTransition(nextState);
}

export function applyAccountsChanged(
  state: AddSessionPickerState,
  accountsForAgent: readonly AgentAccountStatus[],
): AddSessionPickerState {
  const nextValue = resolveShownAccountValue(state, accountsForAgent);
  if (nextValue === state.shownAccountValue) return state;
  return { ...state, shownAccountValue: nextValue };
}

function finishModelPickTransition(state: AddSessionPickerState, operatorSetup: AgentSetup): AddSessionTransition {
  return advanceTransition({ ...state, operatorSetup, queryBySlot: { ...state.queryBySlot, model: '' } });
}

function applyPickListedModel(
  state: AddSessionPickerState,
  modelId: string,
): AddSessionTransition {
  const picked = setupAfterModelPick(state.agentModelCatalog, shownSetupOf(state), modelId);
  if (!hasModelEfforts(state.agentModelCatalog, picked)) return finishModelPickTransition(state, picked);
  return { state: { ...state, operatorSetup: picked, errorText: '', view: 'effort' }, postAction: 'focus' };
}

function applyPickTypedModel(
  state: AddSessionPickerState,
  modelId: string,
): AddSessionTransition {
  return finishModelPickTransition(state, setupAfterTypedPick(shownSetupOf(state), modelId));
}

export function applyPickEffort(state: AddSessionPickerState, effort: string | null): AddSessionTransition {
  return finishModelPickTransition(state, withEffortChoice(shownSetupOf(state), effort));
}

export function applyPickModelOption(state: AddSessionPickerState, option: ModelPickerOption): AddSessionTransition {
  if (option.kind === 'typed') return applyPickTypedModel(state, option.modelId);
  return applyPickListedModel(state, option.modelId);
}

export function applyPickProjectOption(state: AddSessionPickerState, option: ProjectSlotOption): AddSessionTransition {
  switch (option.kind) {
    case 'issue':
      return pickIssue(state, option.project, option.issueNumber);
    case 'project':
      return pickTarget(state, { kind: 'project', row: option.row });
    case 'github':
      return applyPickGithub(state, option.repo);
    case 'choice':
      return pickTarget(state, { kind: option.choice });
  }
}

export function applyBackToModels(state: AddSessionPickerState): AddSessionTransition {
  return applyReopenSlot(state, 'model');
}

export function applyBackToProjects(state: AddSessionPickerState): AddSessionTransition {
  return applyReopenSlot({ ...state, target: NO_TARGET }, 'project');
}

export function applyToggleWorkspaceRepo(state: AddSessionPickerState, repoPath: string): AddSessionPickerState {
  const isPicked = state.pickedRepoPaths.includes(repoPath);
  const pickedRepoPaths = isPicked
    ? state.pickedRepoPaths.filter((candidate) => candidate !== repoPath)
    : [...state.pickedRepoPaths, repoPath];
  return { ...state, pickedRepoPaths, errorText: '' };
}

export function applyFindInput(state: AddSessionPickerState, value: string): AddSessionPickerState {
  if (state.view !== 'model' && state.view !== 'project') return state;
  const issueListedFirstPath = state.view === 'project' ? issueListedFirstPathOf(state.target) : state.issueListedFirstPath;
  return { ...state, queryBySlot: { ...state.queryBySlot, [state.view]: value }, issueListedFirstPath };
}

export function applyWorkspaceFindInput(state: AddSessionPickerState, value: string): AddSessionPickerState {
  return { ...state, workspaceQuery: value };
}

export function applyFolderPathInput(state: AddSessionPickerState, value: string): AddSessionPickerState {
  if (state.folderPath === value) return state;
  return { ...state, folderPath: value };
}

function advanceFromFind(state: AddSessionPickerState): AddSessionTransition | null {
  if (state.view === 'model') {
    const firstOption = modelSlotViewOf(state).sections[0]?.options[0];
    return firstOption ? applyPickModelOption(state, firstOption) : null;
  }
  if (state.queryBySlot.project.trim() !== '') return pickFirstFoundProject(state);
  return state.target.kind === 'none' ? null : advanceTransition(state);
}

function pickFirstFoundProject(state: AddSessionPickerState): AddSessionTransition | null {
  const query = state.queryBySlot.project;
  const issueNumber = issueNumberOf(query);
  const firstIssueProject = issueNumber === null ? undefined : issueProjectsOf(state)[0];
  if (issueNumber !== null && firstIssueProject) return pickIssue(state, firstIssueProject, issueNumber);
  const firstRow = filterRows(state.recentRows, query)[0];
  if (firstRow) return pickTarget(state, { kind: 'project', row: firstRow });
  const firstGithub = visibleGithubRowsOf(state)[0];
  return firstGithub ? applyPickGithub(state, firstGithub.repo) : null;
}

export function applyFindKeydown(
  state: AddSessionPickerState,
  key: string,
  isComposing: boolean,
  hasHighlightedOption: boolean,
): AddSessionTransition | null {
  if (isComposing || hasHighlightedOption || key !== 'Enter') return null;
  return advanceFromFind(state);
}

export function decidePathKeydown(key: string, isComposing: boolean, isRepeat: boolean): 'submit' | 'none' {
  if (isComposing || isRepeat || key === 'Process' || key !== 'Enter') return 'none';
  return 'submit';
}

export function beginRepoScan(state: AddSessionPickerState): { state: AddSessionPickerState; scanNumber: number } {
  const scanNumber = state.scanCount + 1;
  return { state: { ...state, scanCount: scanNumber, scanState: { kind: 'busy', text: 'Scanning your repository roots' } }, scanNumber };
}

export function applyMachineChanged(state: AddSessionPickerState, isHomeMachine: boolean): AddSessionPickerState {
  return { ...state, ...perMachineResetFields(state, isHomeMachine) };
}

export function applyRepoScanReply(state: AddSessionPickerState, scanNumber: number, message: ServerMessage, liveSessions: readonly LiveSession[]): AddSessionPickerState {
  if (scanNumber !== state.scanCount) return state;
  if (message.type === 'repo-roots-scanned' && message.error) {
    return { ...state, scanState: { kind: 'error', text: `The project scan failed: ${message.error}` } };
  }
  const scannedProjects = scannedProjectsOf(message);
  const projectFolderNames = [...new Set(scannedProjects.map((project) => lastPathSegment(project.path).toLowerCase()))];
  const suggestions = message.type === 'repo-roots-scanned' ? (message.suggestions ?? []) : [];
  const scanState: AddSessionScanState = scannedProjects.length === 0 ? { kind: 'empty', suggestions } : { kind: 'idle' };
  const withScanned = { ...state, scannedProjects, projectFolderNames, scanState };
  const recentRows = orderRecentRows(scannedProjects, withScanned.rememberedPicks.agentByPath, liveSessions, (id) => pickAgentIdForState(withScanned, id));
  return { ...withScanned, recentRows, ...reconcileTargetAfterMachineScan(withScanned, recentRows) };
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
  return state.isHomeMachine ? { ...state, githubRepos: repos } : state;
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
  isFocusAdrift: boolean,
): AddSessionTransition {
  if (loadNumber !== state.agentsLoadCount) {
    return { state, postAction: 'none' };
  }
  const replyError = message.type !== 'agents-listed'
    ? (message.type === 'error' ? message.message : `unexpected reply ${message.type}`)
    : (typeof Reflect.get(message, 'error') === 'string' && String(Reflect.get(message, 'error')).length > 0
      ? String(Reflect.get(message, 'error'))
      : null);
  if (replyError !== null) {
    return applyAgentsLoadError(state, loadNumber, replyError, isFocusAdrift);
  }
  const availability = decideAgentAvailability(message);
  const decision = decideAgentPicker(message.agents);
  if (message.scanning && decision.options.length === 0) {
    return { state: { ...state, agentListState: 'loading' }, postAction: 'none' };
  }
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
    target: targetForAgent(state.target, nextAgentId),
  };
  const withAccount: AddSessionPickerState = {
    ...withAgents,
    shownAccountValue: resolveShownAccountValue(withAgents, readAccounts(nextAgentId)),
  };
  const withRows = rebuildRecentRows(withAccount, liveSessions);
  return settleAgentList(withRows, isFocusAdrift);
}

export function applyAgentsBroadcast(
  state: AddSessionPickerState,
  message: ServerMessage,
  liveSessions: readonly LiveSession[],
  readAccounts: (agentId: string) => readonly AgentAccountStatus[],
  isFocusAdrift: boolean,
): AddSessionTransition {
  return applyAgentsListed(state, state.agentsLoadCount, message, liveSessions, readAccounts, isFocusAdrift);
}

export function applyAgentsLoadError(
  state: AddSessionPickerState,
  loadNumber: number,
  reasonText: string,
  isFocusAdrift: boolean,
): AddSessionTransition {
  if (loadNumber !== state.agentsLoadCount || state.agentListState === 'settled') {
    return { state, postAction: 'none' };
  }
  const nextState: AddSessionPickerState = {
    ...state,
    agentListState: 'settled',
    agentWarning: {
      text: `Could not load the agent list (${reasonText}), so the session uses the default agent.`,
      id: null,
    },
  };
  return settleAgentList(nextState, isFocusAdrift);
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

export function buildStartSubmission(
  state: AddSessionPickerState,
  deps: {
    accounts: readonly AgentAccountStatus[];
    readCloneJob: (cloneUrl: string) => RepositoryCloneJob | null;
    suggestName: (base: string) => string;
    defaultTimeoutMs: number;
    hasPendingLaunch: boolean;
  },
): StartSubmissionDecision {
  if (state.spawnGate === 'blocked' || state.workState.kind === 'busy' || deps.hasPendingLaunch) return { kind: 'noop' };
  const cleared: AddSessionPickerState = { ...state, errorText: '' };
  if (cleared.selectedAgentId === NO_AGENT_ID) {
    if (cleared.agentListState === 'loading') {
      return { kind: 'error', state: { ...cleared, errorText: 'The agent list is still loading.' } };
    }
    if (cleared.agentOptions.length > 0) {
      return { kind: 'error', state: { ...cleared, errorText: 'Pick an agent.' } };
    }
  }
  if (cleared.target.kind === 'github' && deps.readCloneJob(cleared.target.repo.cloneUrl)?.state !== 'done') {
    return { kind: 'clone-then-submit', state: cleared, repo: cleared.target.repo };
  }
  const shared = buildSharedStartFields(cleared, deps.accounts);
  if (cleared.target.kind === 'project') {
    return {
      kind: 'request',
      state: cleared,
      request: {
        requestType: 'add-session',
        message: { ...shared, name: deps.suggestName(sessionNameBase(cleared.target.row.name)), path: cleared.target.row.path },
        timeoutMs: deps.defaultTimeoutMs,
      },
    };
  }
  if (cleared.target.kind === 'github') {
    const clonedPath = deps.readCloneJob(cleared.target.repo.cloneUrl)?.path ?? null;
    if (clonedPath === null) {
      return { kind: 'error', state: { ...cleared, errorText: 'The clone has no folder yet.' } };
    }
    return {
      kind: 'request',
      state: cleared,
      request: {
        requestType: 'add-session',
        message: { ...shared, name: deps.suggestName(sessionNameBase(lastPathSegment(cleared.target.repo.fullName))), path: clonedPath },
        timeoutMs: deps.defaultTimeoutMs,
      },
    };
  }
  if (cleared.target.kind === 'issue') {
    return {
      kind: 'request',
      state: cleared,
      request: {
        requestType: 'open-issue-session',
        message: { ...shared, path: cleared.target.project.path, issueNumber: cleared.target.issueNumber },
        timeoutMs: ISSUE_REPLY_TIMEOUT_MS,
      },
    };
  }
  if (cleared.target.kind === 'workspace') {
    const repos = partitionWorkspaceProjects(cleared.scannedProjects, cleared.pickedRepoPaths, '').picked.map((project) => project.path);
    if (repos.length < 2) {
      return { kind: 'error', state: { ...cleared, errorText: 'Pick at least two repositories.' } };
    }
    return {
      kind: 'request',
      state: cleared,
      request: {
        requestType: 'add-session',
        message: { ...shared, name: deps.suggestName(sessionNameBase(lastPathSegment(repos[0]))), path: repos[0], repos },
        timeoutMs: deps.defaultTimeoutMs,
      },
    };
  }
  if (cleared.target.kind === 'folder') {
    const folderPath = cleared.folderPath.trim();
    if (!folderPath && !isShellChosen(cleared)) {
      return { kind: 'error', state: { ...cleared, errorText: 'Enter a folder path.' } };
    }
    return {
      kind: 'request',
      state: cleared,
      request: {
        requestType: 'add-session',
        message: { ...shared, name: deps.suggestName(sessionNameBase(folderPath ? lastPathSegment(folderPath) : SHELL_AGENT_ID)), path: folderPath },
        timeoutMs: deps.defaultTimeoutMs,
      },
    };
  }
  return { kind: 'error', state: { ...cleared, errorText: 'Pick a project.' } };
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

export function decideFocusTarget(state: AddSessionPickerState, isPhoneLayout: boolean): AddSessionFocusTarget {
  if (state.view === 'project' && state.target.kind === 'workspace') return 'workspace-find';
  if (state.view === 'project' && state.target.kind === 'folder') return 'path';
  if (isPhoneLayout) return 'dialog';
  return state.view === 'project' || state.view === 'model' ? 'find' : 'selected-row';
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
