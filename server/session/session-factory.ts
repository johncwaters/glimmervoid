import fs from 'node:fs';
import type { TerminalKeeperAccess } from '../../session/drivers/terminal-host.ts';
import type { ResolvedHookTool } from '../../session/core/hook-tools.ts';
import { sessionUploadsDirectory } from '../uploads-wiring.ts';
import { glimmervoidStatePath } from '../glimmervoid-state.ts';

import type { HookRouter } from '../../detection/hook-source.ts';
import type { UserHook } from '../../session/core/user-hooks-core.ts';
import type { TerminalColors } from '../../session/core/terminal-color-query.ts';
import { createRecorder } from '../../session/session-recorder.ts';
import type { GitWorkspace } from '../../session/worktree/worktree-lifecycle-context.ts';
import { Session } from '../../session/sessions.ts';
import type { PrepareRepository, PrepareSandbox, SessionOptions } from '../../session/sessions.ts';
import type { CloneWaitOutcome } from '../repository-clone.ts';
import { DEFAULT_AGENT_ID, projectHookConfigRelPaths } from '../../session/adapters/index.ts';
import { resolveSessionAccountHome } from '../../session/core/agent-account-core.ts';
import type { SessionAccountHome } from '../../session/core/agent-account-core.ts';
import { SHELL_AGENT_ID } from '../../shared/contracts/config.ts';
import { DEFAULT_CONFIG } from '../config-store.ts';
import { seedWorktreeDependencies } from '../git/dependency-clone.ts';
import { runGit } from '../git/git-exec.ts';
import { GITHUB_CREDENTIAL_SCOPE } from '../../session/core/git-credential-env.ts';
import type { HostSigningKeyStore } from '../commit-signing.ts';
import { hasGhOutside } from '../ssh-signing.ts';
import type { GlimmervoidConfig, ProjectEntry } from '../config-store.ts';
import { configuredIntegrationBranch, configuredWorktreeRoot } from '../core/integration-branch-core.ts';
import { machineSkipsPermissionsByDefault, projectSkipsPermissions } from './core/session-registry-core.ts';
import { keepThroughRestarts } from '../../session/session-takeover.ts';
import { ensureSessionTempFolder } from '../session-temp/session-temp.ts';
import type { PackAgentLaunch } from '../../session/core/pack-session-core.ts';
import { resolveUsageConfig } from '../usage/usage-wiring.ts';
import { readableLaunchSecrets } from '../secrets/launch-secrets.ts';
import type { LaunchSecretsBroker, NeedingProject } from '../secrets/launch-secrets.ts';
import type { PackMcpLaunchHold, PackMcpServer } from '../../shared/contracts/pack.ts';
import { packMcpLaunchOf, packSecretNamesOf } from '../packs/core/pack-core.ts';

type SessionSpawnOverrides = Pick<SessionOptions,
  'requireWorktree' | 'gitWorkspace' | 'settingsPermissions' | 'hookTools' | 'dangerouslySkipPermissions' | 'agent' | 'agentDepth' | 'parent' | 'holdsQuestionsForParent' | 'ephemeral' | 'initialPrompt' | 'doneMeans' | 'promptSuffix' | 'extraClaudeArgs' | 'extraUserHooks' | 'prependPathDirs' | 'spawnEnv'>;

type ShimPathSource = string | (() => string | null);

interface SessionFactoryDependencies {
  configStore: { configPath: string };
  getConfig?: () => GlimmervoidConfig;
  hookRouter: Pick<HookRouter, 'register' | 'unregister'> | null;
  getHookPort: () => number | null;
  getGitWorkspace: () => GitWorkspace | null;
  resolveHookTools: (config: GlimmervoidConfig) => ResolvedHookTool[];
  getUserHooks: (projectId: string) => UserHook[];
  getTerminalColors?: () => TerminalColors;
  commitSigningProgram?: ShimPathSource | null;
  gitCredentialProgram?: ShimPathSource | null;
  ghShimDir?: ShimPathSource | null;
  hostSigningKeys?: Pick<HostSigningKeyStore, 'gitEnvFor' | 'agentSigningNote'> | null;
  homeDir?: string;
  terminalKeeper?: TerminalKeeperAccess;
  getPackAgentLaunch?: () => PackAgentLaunch | null;
  getSecretsBroker?: () => LaunchSecretsBroker | null;
  isolationForProject?: ((project: ProjectEntry, sessionTempFolder: string | null) => SessionIsolation | null) | null;
  packMcpServers?: ((agentId: string, cwd: string) => Promise<PackMcpServer[]>) | null;
  sharedPackMcpServers?: ((agentId: string) => PackMcpServer[]) | null;
  waitForClone?: ((source: string, signal?: AbortSignal) => Promise<CloneWaitOutcome>) | null;
}

function prepareRepositoryFor(
  project: Pick<ProjectEntry, 'path' | 'cloneUrl'>,
  waitForClone: SessionFactoryDependencies['waitForClone'],
): PrepareRepository | null {
  const cloneUrl = project.cloneUrl;
  if (!cloneUrl || !waitForClone) return null;
  const isPresent = () => fs.promises.stat(project.path).then((stat) => stat.isDirectory(), () => false);
  return async (signal) => {
    if (await isPresent()) return { ok: true };
    const waited = await waitForClone(cloneUrl, signal);
    if (!waited.ok) return waited;
    return await isPresent() ? { ok: true } : { ok: false, error: `Repository folder ${project.path} is missing after cloning` };
  };
}

async function packMcpLaunchFor(servers: readonly PackMcpServer[], project: NeedingProject, broker: LaunchSecretsBroker | null): Promise<PackMcpLaunchHold> {
  const secretNames = packSecretNamesOf(servers);
  if (secretNames.length === 0 || broker === null) return packMcpLaunchOf(servers, {});
  const secrets = await readableLaunchSecrets(project, secretNames, broker);
  if ('held' in secrets) return { held: secrets.held.then((values) => packMcpLaunchOf(servers, values)) };
  return packMcpLaunchOf(servers, secrets.values);
}

function resolveShimPath(source: ShimPathSource | null | undefined): string | null {
  if (!source) return null;
  return typeof source === 'function' ? source() : source;
}

function gitCredentialHelperResolverFor(helperProgram: ShimPathSource | null | undefined, isSandboxed: boolean): ((cwd: string) => Promise<string | null>) | null {
  if (!helperProgram) return null;
  if (isSandboxed) return async () => resolveShimPath(helperProgram);
  return async (cwd) => {
    const helperPath = resolveShimPath(helperProgram);
    const ownHelper = await runGit(['config', '--get-urlmatch', 'credential.helper', GITHUB_CREDENTIAL_SCOPE], { cwd });
    return ownHelper.ok && ownHelper.out !== '' ? null : helperPath;
  };
}

interface SessionIsolation {
  prepareSandbox: PrepareSandbox;
}

function createSessionFactory(dependencies: SessionFactoryDependencies) {
  function planLimitsEnabled(config: GlimmervoidConfig): boolean {
    return resolveUsageConfig(config.usage).enabled;
  }

  function ghShimDirsForSpawn(): string[] {
    const shimDir = resolveShimPath(dependencies.ghShimDir);
    return shimDir && hasGhOutside(shimDir, process.env.PATH) ? [shimDir] : [];
  }

  return function makeSession(
    project: ProjectEntry,
    config: GlimmervoidConfig,
    overrides: SessionSpawnOverrides = {},
  ): Session {
    const skipPermissions = overrides.dangerouslySkipPermissions ?? projectSkipsPermissions(project, machineSkipsPermissionsByDefault(config));
    const hookToolConfig = (currentConfig: GlimmervoidConfig): GlimmervoidConfig => project.saneYolo === true ? { ...currentConfig, saneYolo: true } : currentConfig;
    const originalHookTools = dependencies.resolveHookTools(hookToolConfig(config));
    const resolveAccountHome = (): SessionAccountHome => {
      const liveConfig = dependencies.getConfig?.() ?? config;
      const liveProject = liveConfig.projects.find((candidate) => candidate.id === project.id) ?? project;
      return resolveSessionAccountHome(liveConfig.agentAccounts ?? [], liveProject.accountId, overrides.agent ?? liveProject.agent ?? DEFAULT_AGENT_ID);
    };
    const resolvedAgentId = overrides.agent ?? project.agent ?? DEFAULT_AGENT_ID;
    const isMachineShell = resolvedAgentId === SHELL_AGENT_ID;
    const packMcpServersOf = isMachineShell || overrides.ephemeral ? null : dependencies.packMcpServers ?? null;
    const sessionTempFolder = ensureSessionTempFolder(project.id);
    const isolation = dependencies.isolationForProject?.(project, sessionTempFolder) ?? null;
    const prepareSandbox = isolation?.prepareSandbox ?? null;
    const session: Session = new Session({
      id: project.id,
      name: project.name,
      customTitle: project.customTitle,
      taskTitleState: project.taskTitleState,
      prLinks: project.prLinks,
      agentDoneLines: project.agentDoneLines,
      path: project.path,
      workspaceRepos: project.repos,
      dangerouslySkipPermissions: skipPermissions,
      chatUploadsDirectory: sessionUploadsDirectory(project.id),
      agent: project.agent,
      agentSetup: project.agentSetup ?? null,
      isCleanHome: project.agentHome === 'clean',
      parent: project.parent ?? null,
      bypassHookTrust: project.codexBypassHookTrust === true,
      hookRouter: dependencies.hookRouter,
      getHookPort: () => session._terminal().agentDoorPort() ?? dependencies.getHookPort(),
      gitWorkspace: isMachineShell ? null : dependencies.getGitWorkspace(),
      integrationBranch: project.baseBranch || configuredIntegrationBranch(config),
      worktreeRoot: configuredWorktreeRoot(config, project.path),
      worktreeShare: config.worktree?.share ?? DEFAULT_CONFIG.worktree.share,
      seedDependencies: (seedArgs) => seedWorktreeDependencies({ ...seedArgs, hookConfigRelPaths: projectHookConfigRelPaths() }),
      hookTools: originalHookTools,
      resumeSessionId: (project.resumeSessionId as string | null | undefined) || null,
      snoozeCause: project.snoozeCause ?? null,
      planLimits: planLimitsEnabled(config),
      getUserHooks: () => dependencies.getUserHooks(project.id),
      getTerminalColors: dependencies.getTerminalColors ?? null,
      sharedPackMcpServers: isMachineShell ? null : dependencies.sharedPackMcpServers ?? null,
      packMcpServers: packMcpServersOf === null ? null : async (agentId, cwd) => packMcpLaunchFor(await packMcpServersOf(agentId, cwd), { id: project.id, project: project.path, cwd }, dependencies.getSecretsBroker?.() ?? null),
      commitSigningProgram: dependencies.commitSigningProgram ?? null,
      ensureGhShim: typeof dependencies.ghShimDir === 'function' ? dependencies.ghShimDir : null,
      resolveGitCredentialHelper: gitCredentialHelperResolverFor(dependencies.gitCredentialProgram, prepareSandbox !== null),
      hostSigningKeys: dependencies.hostSigningKeys ?? null,
      resolveAccountHome,
      getPackAgentLaunch: isMachineShell ? null : dependencies.getPackAgentLaunch ?? null,
      prepareSandbox, prepareRepository: prepareRepositoryFor(project, dependencies.waitForClone),
      ...overrides,
      prependPathDirs: [...ghShimDirsForSpawn(), ...(overrides.prependPathDirs ?? [])],
      spawnEnv: sessionTempFolder ? { CLAUDE_CODE_TMPDIR: sessionTempFolder, ...(overrides.spawnEnv ?? {}) } : overrides.spawnEnv,
    });
    keepThroughRestarts(session, dependencies.terminalKeeper ?? null);
    session.setRecorder(createRecorder(project.name, { ...(config.capture || {}), baseDir: glimmervoidStatePath('recordings') }));
    return session;
  };
}

export { createSessionFactory };
export type { SessionIsolation, SessionSpawnOverrides };
