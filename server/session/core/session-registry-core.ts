import type { ProjectConfig } from '../../../shared/contracts/config.ts';
import type { SessionState } from '../../../shared/states.ts';
import { STATES } from '../../../shared/states.ts';
import { TOOL_RESULT_HOOK_EVENTS } from '../../../session/core/claude-approval-core.ts';
import { SKIP_PERMISSIONS_BY_DEFAULT } from '../../../shared/settings-ranges.ts';

export type AgentId = ProjectConfig['agent'];

export interface RegistryProject {
  [key: string]: unknown;
  id: string;
  name: string;
  customTitle?: string;
  path: string;
  repos?: string[];
  agent?: AgentId;
  codexBypassHookTrust?: boolean;
  dangerouslySkipPermissions?: boolean;
}

interface RegistrySession {
  ephemeral?: boolean;
  configuredName?: string;
  path?: string;
  workspaceRepos?: string[] | null;
  agentId?: string;
  dangerouslySkipPermissions?: boolean;
  bypassHookTrust?: boolean;
  agentSetup?: unknown;
}

interface RegistryDependencies {
  ensureProjectIds: (projects: RegistryProject[]) => unknown;
  resolveAgentId: (agent: AgentId) => string;
  agentFingerprintOf?: (agentId: string) => string | null;
  capturedAgentFingerprintOf?: (sessionId: string) => string | null;
  skipPermissionsByDefault?: boolean;
}

export interface RestoredSpawnedChildren<SpawnedSession> {
  projects: (RegistryProject & { canRestartFromBrief: boolean })[];
  sessionsById: ReadonlyMap<string, SpawnedSession>;
  finishEndings: () => void;
  deliverUnread: () => void;
}

function machineSkipsPermissionsByDefault(config: { skipPermissionsByDefault?: boolean }): boolean {
  return config.skipPermissionsByDefault ?? SKIP_PERMISSIONS_BY_DEFAULT;
}

function projectSkipsPermissions(project: RegistryProject, skipPermissionsByDefault: boolean): boolean {
  if (typeof project.dangerouslySkipPermissions === 'boolean') return project.dangerouslySkipPermissions;
  return skipPermissionsByDefault;
}

function decideWasActiveFlip(to: SessionState, event: string, pendingRestart: boolean): boolean | null {
  if (event === 'user_snooze') return false;
  if (to === STATES.STARTING || to === STATES.RUNNING) return true;
  if (!pendingRestart && (event === 'user_kill' || to === STATES.DONE || to === STATES.FAILED)) return false;
  return null;
}

const OPERATOR_PROMPT_EXIT_EVENTS: ReadonlySet<string> = new Set(['user_input', 'user_dismiss']);

function decideWasWorkingFlip(to: SessionState, event: string, isIdleCompactionActivity: boolean): boolean | null {
  if (isIdleCompactionActivity) return null;
  if (to === STATES.RUNNING && OPERATOR_PROMPT_EXIT_EVENTS.has(event)) return null;
  if (to === STATES.RUNNING) return true;
  if (to === STATES.STARTING || to === STATES.INITIALIZING || to === STATES.WAITING) return null;
  return false;
}

const TURN_END_HOOK_EVENTS: ReadonlySet<string> = new Set(['stop', 'stopfailure']);

function decideTurnWorkingFromHook(hookEvent: string): boolean | null {
  const normalizedEvent = hookEvent.toLowerCase();
  if (TOOL_RESULT_HOOK_EVENTS.has(normalizedEvent)) return true;
  if (TURN_END_HOOK_EVENTS.has(normalizedEvent)) return false;
  return null;
}

function haveSameWorkspaceRepos(projectRepos: string[] | undefined, sessionRepos: string[] | null | undefined): boolean {
  const configured = projectRepos ?? [];
  const running = sessionRepos ?? [];
  return configured.length === running.length && configured.every((repoPath, index) => repoPath === running[index]);
}

function shouldStartAfterModify(previousState: string): boolean {
  return previousState !== STATES.DORMANT;
}

function diffProjects(
  currentSessions: Map<string, RegistrySession>,
  newProjects: RegistryProject[],
  dependencies: RegistryDependencies,
) {
  dependencies.ensureProjectIds(newProjects);
  const agentFingerprintOf = dependencies.agentFingerprintOf ?? (() => null);
  const capturedAgentFingerprintOf = dependencies.capturedAgentFingerprintOf ?? (() => null);
  const skipPermissionsByDefault = dependencies.skipPermissionsByDefault === true;
  const newProjectsById = new Map<string, RegistryProject>(newProjects.map((project) => [project.id, project]));
  const added: RegistryProject[] = [];
  const removed: string[] = [];
  const modified: RegistryProject[] = [];
  const renamed: RegistryProject[] = [];
  const unchanged: string[] = [];

  for (const [id, session] of currentSessions) {
    if (session.ephemeral) continue;
    if (!newProjectsById.has(id)) {
      removed.push(id);
      continue;
    }
    const project = newProjectsById.get(id);
    if (!project) continue;
    const pathChanged = project.path !== session.path;
    const permissionsChanged = projectSkipsPermissions(project, skipPermissionsByDefault) !== session.dangerouslySkipPermissions;
    const resolvedAgentId = dependencies.resolveAgentId(project.agent);
    const agentChanged = resolvedAgentId !== session.agentId
      || agentFingerprintOf(resolvedAgentId) !== capturedAgentFingerprintOf(id);
    const hookTrustChanged = (project.codexBypassHookTrust === true) !== session.bypassHookTrust;
    const workspaceReposChanged = !haveSameWorkspaceRepos(project.repos, session.workspaceRepos);
    const agentSetupChanged = JSON.stringify(project.agentSetup ?? null) !== JSON.stringify(session.agentSetup ?? null);
    if (pathChanged || permissionsChanged || agentChanged || hookTrustChanged || workspaceReposChanged || agentSetupChanged) {
      modified.push(project);
      continue;
    }
    if (project.name !== session.configuredName) {
      renamed.push(project);
      continue;
    }
    unchanged.push(id);
  }
  for (const [id, project] of newProjectsById) {
    if (!currentSessions.has(id)) added.push(project);
  }
  return { added, removed, modified, renamed, unchanged };
}

export { decideTurnWorkingFromHook, decideWasActiveFlip, decideWasWorkingFlip, diffProjects, machineSkipsPermissionsByDefault, projectSkipsPermissions, shouldStartAfterModify };
