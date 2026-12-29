import { emptyStartPicks } from '#shared/start-picks-core.ts';
import { lastPathSegment } from '../add-session-core.ts';
import type { RecentRow, ScannedProject } from '../add-session-core.ts';

interface ProjectTarget {
  readonly kind: 'project';
  readonly row: RecentRow;
}

interface GithubTarget {
  readonly kind: 'github';
  readonly repo: { readonly fullName: string };
}

interface IssueTarget {
  readonly kind: 'issue';
  readonly project: ScannedProject;
  readonly issueNumber: number;
  readonly listedFirstPath: string | null;
}

type PreservedTarget =
  | { readonly kind: 'none' }
  | ProjectTarget
  | GithubTarget
  | IssueTarget
  | { readonly kind: 'workspace' }
  | { readonly kind: 'folder' };

interface MachineScopedCounts {
  readonly settingsLoadCount: number;
  readonly agentsLoadCount: number;
  readonly scanCount: number;
}

interface ReconcilableState {
  readonly isHomeMachine: boolean;
  readonly target: PreservedTarget;
  readonly scannedProjects: readonly ScannedProject[];
  readonly pickedRepoPaths: readonly string[];
  readonly errorText: string;
}

const NO_TARGET = { kind: 'none' } as const;

export function perMachineResetFields(state: MachineScopedCounts, isHomeMachine: boolean) {
  return {
    isHomeMachine,
    rememberedPicks: emptyStartPicks(),
    scannedProjects: [] as readonly ScannedProject[],
    recentRows: [] as readonly RecentRow[],
    githubRepos: null,
    projectFolderNames: null,
    agentOptions: [] as readonly { readonly id: string; readonly label: string }[],
    settingsState: 'loading' as const,
    settingsLoadCount: state.settingsLoadCount + 1,
    agentsLoadCount: state.agentsLoadCount + 1,
    scanCount: state.scanCount + 1,
    issueListedFirstPath: null,
    agentWarning: null,
    settingsWarning: null,
    spawnGate: 'open' as const,
    agentListState: 'loading' as const,
    operatorAccountChoice: null,
    shownAccountValue: '',
    errorText: '',
    scanState: { kind: 'idle' } as const,
  };
}

function findMatchingRow(rows: readonly RecentRow[], path: string, name: string): RecentRow | null {
  const lower = name.toLowerCase();
  return rows.find((row) => row.path === path) ?? rows.find((row) => row.name.toLowerCase() === lower) ?? null;
}

function findMatchingProject(projects: readonly ScannedProject[], path: string, name: string): ScannedProject | null {
  const lower = name.toLowerCase();
  return projects.find((project) => project.path === path) ?? projects.find((project) => project.name.toLowerCase() === lower) ?? null;
}

function reconcileWorkspacePaths(projects: readonly ScannedProject[], pickedPaths: readonly string[]): string[] {
  const rematched: string[] = [];
  for (const pickedPath of pickedPaths) {
    const matched = findMatchingProject(projects, pickedPath, lastPathSegment(pickedPath));
    if (matched && !rematched.includes(matched.path)) rematched.push(matched.path);
  }
  return rematched;
}

export function reconcileTargetAfterMachineScan<Target extends PreservedTarget>(
  state: ReconcilableState & { readonly target: Target },
  recentRows: readonly RecentRow[],
): { readonly target: Target | typeof NO_TARGET | ProjectTarget; readonly pickedRepoPaths: readonly string[]; readonly errorText: string } {
  const { target, pickedRepoPaths, errorText } = state;
  if (target.kind === 'project') {
    const matched = findMatchingRow(recentRows, target.row.path, target.row.name);
    return { target: matched ? { kind: 'project', row: matched } : NO_TARGET, pickedRepoPaths, errorText: matched ? '' : errorText };
  }
  if (target.kind === 'issue') {
    const matched = findMatchingProject(state.scannedProjects, target.project.path, target.project.name);
    const nextTarget = matched ? ({ ...target, project: matched, listedFirstPath: matched.path } as Target) : NO_TARGET;
    return { target: nextTarget, pickedRepoPaths, errorText: matched ? '' : errorText };
  }
  if (target.kind === 'github' && !state.isHomeMachine) {
    const matched = findMatchingRow(recentRows, '', lastPathSegment(target.repo.fullName));
    return { target: matched ? { kind: 'project', row: matched } : NO_TARGET, pickedRepoPaths, errorText: matched ? '' : errorText };
  }
  if (target.kind === 'workspace') {
    return { target, pickedRepoPaths: reconcileWorkspacePaths(state.scannedProjects, pickedRepoPaths), errorText };
  }
  return { target, pickedRepoPaths, errorText };
}
