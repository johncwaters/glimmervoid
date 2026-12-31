import type { HomeRepository } from '#shared/contracts/machines.ts';
import type { LinkedMachineSessions } from '../../state/collections/machines.ts';
import { lastPathSegment } from '../../add-session-core.ts';
import { inNameOrder, stateNoteOf } from '../../machines/machines-core.ts';
import { HOME_SERVER } from '../../server-key-core.ts';
import type { ServerKey } from '../../server-key-core.ts';

export interface FocusedShellSource {
  readonly sessionId: string;
  readonly server: ServerKey;
  readonly path: string;
  readonly repositoryKey: string | null;
}

export type RailShellFolderPlan =
  | { readonly kind: 'exact'; readonly path: string; readonly folderLabel: string }
  | { readonly kind: 'machine-session'; readonly machineId: string; readonly sessionId: string; readonly repositoryKey: string; readonly folderLabel: string }
  | { readonly kind: 'scan-repo'; readonly repositoryKey: string }
  | { readonly kind: 'home' };

export interface RailShellDeviceOption {
  readonly key: string;
  readonly server: ServerKey;
  readonly label: string;
  readonly detail?: string;
  readonly disabled: boolean;
  readonly needsWake: boolean;
  readonly folderPlan: RailShellFolderPlan;
}

export interface RailShellControlView {
  readonly hasMachines: boolean;
  readonly buttonLabel: string;
  readonly homeOption: RailShellDeviceOption;
  readonly deviceOptions: readonly RailShellDeviceOption[];
}

interface ScannedProjectDirectory {
  readonly projects: readonly { readonly name: string; readonly path: string; readonly isGit?: boolean; readonly repositoryKey?: string }[];
}

const HOME_LABEL = 'This machine';
const DEFAULT_BUTTON_LABEL = 'New terminal';
const HOME_PLAN: RailShellFolderPlan = { kind: 'home' };

function fallbackFolderLabelOf(repositoryKey: string): string {
  const slashIndex = repositoryKey.indexOf('/');
  return slashIndex < 0 ? repositoryKey : (repositoryKey.slice(slashIndex + 1).trim() || repositoryKey);
}

export function focusedRepositoryKeyOf(
  focused: { readonly sessionId: string; readonly server: ServerKey; readonly path: string } | null,
  homeRepos: readonly HomeRepository[],
  linked: readonly LinkedMachineSessions[],
): string | null {
  if (focused === null) return null;
  if (focused.server === HOME_SERVER) {
    return homeRepos.find((repo) => repo.path === focused.path)?.repositoryKey ?? null;
  }
  const machineEntry = linked.find(({ machine }) => machine.id === focused.server);
  return machineEntry?.sessions.find(({ id }) => id === focused.sessionId)?.repositoryKey ?? null;
}

function exactPlanOf(rawPath: string): RailShellFolderPlan {
  const trimmed = rawPath.trim();
  if (!trimmed) return HOME_PLAN;
  return { kind: 'exact', path: trimmed, folderLabel: lastPathSegment(trimmed) };
}

function folderPlanForHome(focused: FocusedShellSource | null, homeRepos: readonly HomeRepository[]): RailShellFolderPlan {
  if (focused === null) return HOME_PLAN;
  if (focused.server === HOME_SERVER) return exactPlanOf(focused.path);
  if (focused.repositoryKey === null) return HOME_PLAN;
  const matchingHomeRepo = homeRepos.find((repo) => repo.repositoryKey === focused.repositoryKey);
  if (matchingHomeRepo) return exactPlanOf(matchingHomeRepo.path);
  return { kind: 'scan-repo', repositoryKey: focused.repositoryKey };
}

function folderPlanForMachine(
  focused: FocusedShellSource | null,
  machineId: string,
  sessions: LinkedMachineSessions['sessions'],
): RailShellFolderPlan {
  if (focused === null) return HOME_PLAN;
  if (focused.server === machineId) return exactPlanOf(focused.path);
  if (focused.repositoryKey === null) return HOME_PLAN;
  const matchingSession = sessions.find((session) => session.repositoryKey === focused.repositoryKey);
  if (matchingSession) {
    return {
      kind: 'machine-session',
      machineId,
      sessionId: matchingSession.id,
      repositoryKey: focused.repositoryKey,
      folderLabel: matchingSession.projectName || fallbackFolderLabelOf(focused.repositoryKey),
    };
  }
  return { kind: 'scan-repo', repositoryKey: focused.repositoryKey };
}

export function refreshMachineFolderPlan(
  machineId: string,
  plan: RailShellFolderPlan,
  linked: readonly LinkedMachineSessions[],
): RailShellFolderPlan {
  if (plan.kind !== 'scan-repo') return plan;
  const machineEntry = linked.find(({ machine }) => machine.id === machineId);
  const matchingSession = machineEntry?.sessions.find((session) => session.repositoryKey === plan.repositoryKey);
  if (!matchingSession) return plan;
  return {
    kind: 'machine-session',
    machineId,
    sessionId: matchingSession.id,
    repositoryKey: plan.repositoryKey,
    folderLabel: matchingSession.projectName || fallbackFolderLabelOf(plan.repositoryKey),
  };
}

function connectedDetailOf(plan: RailShellFolderPlan): string | undefined {
  if (plan.kind === 'exact' || plan.kind === 'machine-session') return plan.folderLabel;
  return undefined;
}

function homeOptionOf(focused: FocusedShellSource | null, homeRepos: readonly HomeRepository[]): RailShellDeviceOption {
  const folderPlan = folderPlanForHome(focused, homeRepos);
  return {
    key: 'home',
    server: HOME_SERVER,
    label: HOME_LABEL,
    detail: connectedDetailOf(folderPlan),
    disabled: false,
    needsWake: false,
    folderPlan,
  };
}

function machineOptionOf(focused: FocusedShellSource | null, { machine, sessions }: LinkedMachineSessions): RailShellDeviceOption {
  const isConnected = machine.state === 'connected';
  const folderPlan = folderPlanForMachine(focused, machine.id, sessions);
  return {
    key: `machine:${machine.id}`,
    server: machine.id,
    label: machine.name,
    detail: isConnected ? connectedDetailOf(folderPlan) : stateNoteOf(machine),
    disabled: !isConnected && !machine.canWake,
    needsWake: !isConnected && machine.canWake,
    folderPlan,
  };
}

function singleMachineButtonLabel(homeOption: RailShellDeviceOption): string {
  if (homeOption.folderPlan.kind === 'exact') return `${DEFAULT_BUTTON_LABEL} in ${homeOption.folderPlan.folderLabel}`;
  return DEFAULT_BUTTON_LABEL;
}

export function railShellControlViewOf(
  focused: FocusedShellSource | null,
  homeRepos: readonly HomeRepository[],
  linked: readonly LinkedMachineSessions[],
): RailShellControlView {
  const homeOption = homeOptionOf(focused, homeRepos);
  const orderedMachines = inNameOrder(linked.filter(({ machine }) => machine.canOpenFrame !== false));
  const hasMachines = orderedMachines.length > 0;
  return {
    hasMachines,
    buttonLabel: hasMachines ? DEFAULT_BUTTON_LABEL : singleMachineButtonLabel(homeOption),
    homeOption,
    deviceOptions: hasMachines ? [homeOption, ...orderedMachines.map((entry) => machineOptionOf(focused, entry))] : [homeOption],
  };
}

export function isSameRailShellControlView(left: RailShellControlView, right: RailShellControlView): boolean {
  if (left.hasMachines !== right.hasMachines || left.buttonLabel !== right.buttonLabel) return false;
  if (left.deviceOptions.length !== right.deviceOptions.length) return false;
  return left.deviceOptions.every((option, index) => {
    const other = right.deviceOptions[index];
    if (!other) return false;
    return option.key === other.key
      && option.server === other.server
      && option.label === other.label
      && option.detail === other.detail
      && option.disabled === other.disabled
      && option.needsWake === other.needsWake
      && JSON.stringify(option.folderPlan) === JSON.stringify(other.folderPlan);
  });
}

export function findMatchingScannedProjectPath(
  directories: readonly ScannedProjectDirectory[],
  repositoryKey: string,
): string {
  const wanted = repositoryKey.trim().toLowerCase();
  if (!wanted) return '';
  const matchedPaths = new Set<string>();
  for (const directory of directories) {
    for (const project of directory.projects) {
      if (project.isGit !== true) continue;
      if (project.repositoryKey?.trim().toLowerCase() !== wanted) continue;
      const trimmedPath = project.path.trim();
      if (trimmedPath) matchedPaths.add(trimmedPath);
    }
  }
  return matchedPaths.size === 1 ? ([...matchedPaths][0] ?? '') : '';
}
