import fs from 'node:fs';
import type { Server } from 'node:http';

import { pickAutoResume, resumePromptFor } from '../../session/core/auto-resume.ts';
import { projectSessionCard } from '../../session/core/snapshot-projection.ts';
import type { Session } from '../../session/sessions.ts';
import { isSameDirectoryPath } from '../../shared/canonical-paths.ts';
import { STATES } from '../../shared/states.ts';
import type { AgentId, RegistryProject, RestoredSpawnedChildren } from './core/session-registry-core.ts';
import { diffProjects, machineSkipsPermissionsByDefault, shouldStartAfterModify } from './core/session-registry-core.ts';
import { configuredIntegrationBranch } from '../core/integration-branch-core.ts';
import type { WorktreeSettings } from '../../shared/contracts/index.ts';
import type { AgentAccount } from '../../shared/contracts/agent-accounts.ts';
import type { SessionWorktree, WorktreeArgs } from '../git/git-workspace.ts';
import { errorMessage } from '../../shared/text.ts';
import { removeSessionTempFolder } from '../session-temp/session-temp.ts';
import { releaseEveryUnheldAgentHomeSecrets } from '../../session/agent-home.ts';
import { sweepOrphans } from '../../detection/settings-injector.ts';
import { getAdapter } from '../../session/adapters/index.ts';
import { clock } from '../../shared/clock.ts';

interface RegistryConfig extends Record<string, unknown> {
  projects: RegistryProject[];
  worktree?: WorktreeSettings;
  agentAccounts?: AgentAccount[];
  skipPermissionsByDefault?: boolean;
}

interface RegistryGitWorkspace {
  listSessionWorktrees: (input: WorktreeArgs) => SessionWorktree[];
  removeWorktreeByPath: (input: WorktreeArgs & { cause: 'boot-reconcile' }) => void;
}

interface RegistrySpawnGate {
  run: (callback: () => unknown, options?: { isStillWanted?: () => boolean; claimant?: Session }) => Promise<unknown>;
  holdUntil?: (released: Promise<void>) => void;
}

interface SessionRegistryDependencies {
  httpServer: Server;
  sessions: Map<string, Session>;
  config: RegistryConfig;
  configStore: { save: (mutator: (config: RegistryConfig) => void) => RegistryConfig | null };
  makeSession: (project: RegistryProject, config: RegistryConfig) => Session;
  wireSessionEvents: (session: Session) => void;
  closeSessionDataClients: (id: string) => void;
  notificationManager: { acknowledge: (id: string) => void };
  broadcastControl: (message: Record<string, unknown>) => void;
  applySettingsReload: (config: RegistryConfig) => void;
  spawnGate: RegistrySpawnGate;
  gitWorkspaceSync: RegistryGitWorkspace;
  reconcileSessionWorktrees: (input: ReconcileWorktreesOptions) => void;
  carryWorktreeAcrossRecreate: (oldSession: Session | null, newSession: Session, currentSessionFor?: (id: string) => Session | null) => unknown;
  restoreSpawnedChildren?: () => RestoredSpawnedChildren<Session>;
  relinkWaitingChildren?: (parent: Session) => void;
  takeOverRunningAgents?: (sessionById: ReadonlyMap<string, Session>) => Promise<void>;
  ensureProjectIds: (projects: RegistryProject[]) => boolean;
  resolveAgentId: (agent: AgentId) => string;
  agentFingerprintOf?: (agentId: string) => string | null;
  logger: Pick<Console, 'log' | 'warn'>;
}

interface ReconcileWorktreesOptions {
  projects: RegistryProject[];
  sessions: ReadonlyMap<string, Session>;
  gitWorkspaceSync: RegistryGitWorkspace;
  integrationBranch: string | null;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

interface SessionRegistry {
  applyConfigReload(newConfig: RegistryConfig): void;
  cancelAutoResume(): void;
  getProjectNameById(projectId: string): string | null;
  getProjectPathById(projectId: string): string | null;
  getSession(id: string): Session | null;
  initialize(): void;
  recreateSessionsWithChangedAgents(): void;
  teardownSession(id: string, logLabel: string): boolean;
}

function runAutoResume(
  sessions: ReadonlyMap<string, Session>,
  config: RegistryConfig,
  spawnGate: RegistrySpawnGate,
  logger: Pick<Console, 'warn'> = console,
): Promise<unknown[]> {
  const ids = pickAutoResume(config.projects, config, clock.nowMs());
  const runs: Promise<unknown>[] = [];
  for (const id of ids) {
    const session = sessions.get(id);
    if (!session) continue;
    session.holdResumePromptForNextStart(resumePromptFor(config.projects.find((project) => project.id === id), session.agentSpawnBudget().liveChildren > 0));
    runs.push(
      spawnGate.run(() => {
        if (session.state !== STATES.DORMANT) return null;
        return session.start();
      }, {
        isStillWanted: () => session.state === STATES.DORMANT,
        claimant: session,
      }).catch((error: unknown) => {
        logger.warn(`[boot] auto-resume failed for ${session.name}: ${errorMessage(error)}`);
      }),
    );
  }
  return Promise.all(runs);
}

function releaseDroppedWorkspaceMembers(oldSession: Session, newSession: Session, currentSessionFor?: (id: string) => Session | null): Promise<void> {
  return Promise.resolve(oldSession._killReap)
    .catch(() => {})
    .then(() => {
      const liveSession = currentSessionFor?.(oldSession.id) ?? newSession;
      const keepRepoPaths = isSameDirectoryPath(liveSession.path, oldSession.path) ? liveSession.workspaceRepos ?? [] : [];
      return oldSession.releaseDroppedWorkspaceMembers(keepRepoPaths);
    })
    .catch((error: unknown) => console.warn(`[config] releasing dropped workspace members failed for ${oldSession.name}: ${errorMessage(error)}`));
}

function carryWorktreeAcrossRecreate(oldSession: Session | null, newSession: Session, currentSessionFor?: (id: string) => Session | null): unknown {
  if (oldSession?.workspaceRepos) return releaseDroppedWorkspaceMembers(oldSession, newSession, currentSessionFor);
  const carry = oldSession?.getWorktreeCarry?.();
  if (!oldSession || !carry) return;
  if (isSameDirectoryPath(newSession.path, oldSession.path)) {
    try {
      newSession.adoptWorktree({
        worktreeDir: carry.worktreeDir,
        branch: carry.branch,
        base: carry.base,
      });
    } catch (error) {
      console.warn(`[config] worktree carry-over adopt failed for ${newSession.name}: ${errorMessage(error)}`);
    }
    return;
  }
  return Promise.resolve(oldSession._killReap)
    .catch(() => {})
    .then(() => oldSession.discardWorktreeIfClean())
    .catch(() => {});
}

function reconcileSessionWorktrees({
  projects,
  sessions,
  gitWorkspaceSync,
  integrationBranch,
  log = console.log,
  warn = console.warn,
}: ReconcileWorktreesOptions): void {
  const reconciledRoots = new Set<string>();
  for (const project of projects) {
    if (!project.path || reconciledRoots.has(project.path) || !fs.existsSync(project.path)) continue;
    reconciledRoots.add(project.path);
    for (const worktree of gitWorkspaceSync.listSessionWorktrees({
      projectPath: project.path,
      integrationBranch,
      configuredIntegrationBranch: integrationBranch,
    })) {
      const session = sessions.get(worktree.id);
      if (session && isSameDirectoryPath(session.path, project.path) && fs.existsSync(worktree.cwd)) {
        session.adoptWorktree({
          worktreeDir: worktree.cwd,
          branch: worktree.branch,
          base: worktree.integrationBranch || integrationBranch,
          hasUnmergedWork: worktree.hasWork,
        });
        log(`[worktree] re-adopted ${worktree.hasWork ? 'pending-review' : 'clean'} worktree for ${session.name} (${worktree.branch})`);
        continue;
      }
      if (worktree.hasWork) {
        warn(`[worktree] keeping orphan worktree with unmerged work: ${worktree.branch} (${worktree.cwd})`);
        continue;
      }
      gitWorkspaceSync.removeWorktreeByPath({
        projectPath: project.path,
        cwd: worktree.cwd,
        branch: worktree.branch,
        cause: 'boot-reconcile',
      });
    }
  }
}

function removeLeftovers({ config, logger }: SessionRegistryDependencies, keptSessionIds: readonly string[]): void {
  try {
    sweepOrphans(undefined, undefined, keptSessionIds);
  } catch (error) {
    logger.warn(`[hooks] old hook folders were not swept: ${errorMessage(error)}`);
  }
  releaseEveryUnheldAgentHomeSecrets(process.env, (config.agentAccounts ?? []).flatMap((account) => {
    const profile = getAdapter(account.agent)?.accountHomeProfile;
    return profile ? [{ profile, folder: account.folder }] : [];
  }));
}

async function recoverSessions(dependencies: SessionRegistryDependencies, restored: RestoredSpawnedChildren<Session>, cancelled: AbortSignal): Promise<void> {
  const { config, logger, spawnGate } = dependencies;
  const sessionById = new Map([...dependencies.sessions, ...restored.sessionsById]);
  await dependencies.takeOverRunningAgents?.(sessionById);
  if (cancelled.aborted) return;
  const keptSessionIds = [...sessionById.values()].filter((session) => session.hasLivePty).map((session) => session.id);
  removeLeftovers(dependencies, keptSessionIds);
  const projects = [...config.projects, ...restored.projects].filter((project) => !keptSessionIds.includes(project.id));
  void runAutoResume(sessionById, { ...config, projects }, spawnGate, logger);
  if (config.autoResume !== false) restored.deliverUnread();
}

function createBootRecovery(dependencies: SessionRegistryDependencies, readRestored: () => RestoredSpawnedChildren<Session>) {
  const { httpServer, logger, spawnGate } = dependencies;
  const cancelled = new AbortController();
  const settled = new AbortController();

  function recover(): void {
    recoverSessions(dependencies, readRestored(), cancelled.signal)
      .catch((error: unknown) => logger.warn(`[boot] sessions could not be recovered: ${errorMessage(error)}`))
      .finally(() => settled.abort());
  }

  return {
    holdStarts(): void {
      spawnGate.holdUntil?.(new Promise((resolve) => { settled.signal.addEventListener('abort', () => resolve(), { once: true }); }));
    },
    recoverOnceListening(): void {
      if (httpServer.listening) recover();
      if (!httpServer.listening) httpServer.once('listening', recover);
    },
    cancel(): void {
      cancelled.abort();
      settled.abort();
      httpServer.off('listening', recover);
    },
  };
}

function createSessionRegistry(dependencies: SessionRegistryDependencies): SessionRegistry {
  const { sessions, config } = dependencies;
  const agentFingerprintOf = dependencies.agentFingerprintOf ?? (() => null);
  const capturedAgentFingerprints = new Map<string, string | null>();
  let restored: RestoredSpawnedChildren<Session> = { projects: [], sessionsById: new Map(), finishEndings: () => {}, deliverUnread: () => {} };
  const bootRecovery = createBootRecovery(dependencies, () => restored);

  function captureAgentFingerprint(project: RegistryProject): void {
    capturedAgentFingerprints.set(project.id, agentFingerprintOf(dependencies.resolveAgentId(project.agent)));
  }

  function getSession(id: string): Session | null {
    return sessions.get(id) || null;
  }

  function getProjectPathById(projectId: string): string | null {
    return config.projects.find((candidate) => candidate.id === projectId)?.path ?? null;
  }

  function getProjectNameById(projectId: string): string | null {
    const project = config.projects.find((candidate) => candidate.id === projectId);
    return project ? project.name : null;
  }

  function initialize(): void {
    bootRecovery.holdStarts();
    for (const project of config.projects) {
      const session = dependencies.makeSession(project, config);
      sessions.set(project.id, session);
      captureAgentFingerprint(project);
      dependencies.wireSessionEvents(session);
    }
    restored = dependencies.restoreSpawnedChildren?.() ?? restored;
    try {
      dependencies.reconcileSessionWorktrees({
        projects: [...config.projects, ...restored.projects],
        sessions: new Map([...sessions, ...restored.sessionsById]),
        gitWorkspaceSync: dependencies.gitWorkspaceSync,
        integrationBranch: configuredIntegrationBranch(config),
      });
    } catch (error) {
      dependencies.logger.warn(`[worktree] worktree reconcile failed: ${errorMessage(error)}`);
    }
    restored.finishEndings();
    bootRecovery.recoverOnceListening();
  }

  function teardownSession(id: string, logLabel: string): boolean {
    const session = sessions.get(id);
    if (!session) return false;
    dependencies.closeSessionDataClients(id);

    dependencies.notificationManager.acknowledge(id);

    session.destroy();
    Promise.resolve(session._killReap)
      .catch(() => {})
      .then(() => session.discardWorktree?.())
      .catch(() => {})
      .then(() => removeSessionTempFolder(id, dependencies.logger));
    sessions.delete(id);
    capturedAgentFingerprints.delete(id);
    dependencies.broadcastControl({ type: 'session-removed', id, session: session.name });
    dependencies.logger.log(`${logLabel}: ${session.name}`);
    return true;
  }

  function addSessions(added: RegistryProject[], newConfig: RegistryConfig): void {
    for (const project of added) {
      const session = dependencies.makeSession(project, newConfig);
      sessions.set(project.id, session);
      captureAgentFingerprint(project);
      dependencies.wireSessionEvents(session);
      dependencies.broadcastControl({
        type: 'session-added',
        ...projectSessionCard(session),
      });
      session.start();
      dependencies.logger.log(`[config] Added session: ${project.name}`);
    }
  }

  function modifySessions(modified: RegistryProject[], newConfig: RegistryConfig): void {
    for (const project of modified) {
      const oldSession = sessions.get(project.id);
      if (!oldSession) continue;
      const wasDormant = !shouldStartAfterModify(oldSession.state);
      dependencies.closeSessionDataClients(project.id);
      dependencies.notificationManager.acknowledge(project.id);

      const carriedChatOutbox = oldSession.chatOutboxEntries;
      const carriedAgentDoneLines = oldSession.agentDoneLines;
      oldSession.destroy('replaced');
      const newSession = dependencies.makeSession(project, newConfig);
      sessions.set(project.id, newSession);
      captureAgentFingerprint(project);
      dependencies.wireSessionEvents(newSession);
      dependencies.relinkWaitingChildren?.(newSession);
      newSession.adoptChatOutbox(carriedChatOutbox);
      newSession.setAgentDoneLines(carriedAgentDoneLines);
      dependencies.carryWorktreeAcrossRecreate(oldSession, newSession, getSession);
      dependencies.broadcastControl({
        type: 'session-modified',
        ...projectSessionCard(newSession),
      });
      if (!wasDormant) newSession.start();
      dependencies.logger.log(`[config] Modified session: ${project.name}${wasDormant ? ' (left dormant)' : ''}`);
    }
  }

  function renameSessions(renamed: RegistryProject[]): void {
    for (const project of renamed) {
      const session = sessions.get(project.id);
      if (!session) continue;
      const oldName = session.configuredName;
      session.configuredName = project.name;
      if (session.nameSource === 'configured') {
        dependencies.broadcastControl({ type: 'session-renamed', id: project.id, newName: session.name, nameSource: session.nameSource });
      }
      dependencies.logger.log(`[config] Renamed session: ${oldName} → ${project.name}`);
    }
  }

  function diffAgainst(newConfig: RegistryConfig) {
    return diffProjects(sessions, newConfig.projects, {
      ensureProjectIds: dependencies.ensureProjectIds,
      resolveAgentId: dependencies.resolveAgentId,
      agentFingerprintOf,
      capturedAgentFingerprintOf: (sessionId: string) => capturedAgentFingerprints.get(sessionId) ?? null,
      skipPermissionsByDefault: machineSkipsPermissionsByDefault(newConfig),
    });
  }

  function recreateSessionsWithChangedAgents(): void {
    const sessionsWithoutLiveAgent = diffAgainst(config).modified.filter((project) => !sessions.get(project.id)?.hasLivePty);
    modifySessions(sessionsWithoutLiveAgent, config);
  }

  function applyConfigReload(newConfig: RegistryConfig): void {
    const assigned = dependencies.ensureProjectIds(newConfig.projects);
    const diff = diffAgainst(newConfig);
    for (const id of diff.removed) teardownSession(id, '[config] Removed session');
    addSessions(diff.added, newConfig);
    modifySessions(diff.modified, newConfig);
    renameSessions(diff.renamed);
    for (const project of newConfig.projects) sessions.get(project.id)?.setCustomTitle(project.customTitle ?? null);
    config.projects = newConfig.projects;
    dependencies.applySettingsReload(newConfig);
    if (!assigned) return;
    try {
      dependencies.configStore.save((freshConfig) => { freshConfig.projects = newConfig.projects; });
    } catch (error) {
      dependencies.logger.warn(`[config] Failed to persist assigned project IDs on reload: ${errorMessage(error)}`);
    }
  }

  return {
    applyConfigReload,
    cancelAutoResume: bootRecovery.cancel,
    getProjectNameById,
    getProjectPathById,
    getSession,
    initialize,
    recreateSessionsWithChangedAgents,
    teardownSession,
  };
}

export {
  carryWorktreeAcrossRecreate,
  createSessionRegistry,
  reconcileSessionWorktrees,
  runAutoResume,
};
export type { RegistryConfig };
