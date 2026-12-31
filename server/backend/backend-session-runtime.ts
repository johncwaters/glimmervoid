import http from 'node:http';
import type { Server } from 'node:http';
import { HookRouter } from '../../detection/hook-source.ts';
import { hooksForProject } from '../../session/core/user-hooks-core.ts';
import type { GitWorkspace } from '../../session/worktree/worktree-lifecycle-context.ts';
import type { ControlBroadcast } from './backend-websockets.ts';
import type { ConfigStore, GlimmervoidConfig, ProjectEntry } from '../config-store.ts';
import type { OutcomeRecorder } from '../../shared/outcome-names.ts';
import { glimmervoidStatePath } from '../glimmervoid-state.ts';
import { HOST_SIGNING_KEY_FOLDER_NAME } from '../core/glimmervoid-state-core.ts';
import { resolveHookTools } from '../hook-tools.ts';
import { createSessionFactory } from '../session/session-factory.ts';
import type { SessionIsolation } from '../session/session-factory.ts';
import { selfLaunch } from '../runtime-paths.ts';
import { createSshSigner, installCommitSigningShim, installGhShim, installGitCredentialShim } from '../ssh-signing.ts';
import { createHostSigningKeyStore } from '../commit-signing.ts';
import { commandFor, getAdapter } from '../../session/adapters/index.ts';
import { createAgentAccounts } from '../agent-login/agent-accounts.ts';
import { DEFAULT_TERMINAL_COLORS } from '../../session/core/terminal-color-query.ts';
import type { TerminalColors } from '../../session/core/terminal-color-query.ts';
import { createTerminalKeeperConnection } from '../../session/terminal-keeper/keeper-connection.ts';
import { createPackSessionFiles } from '../packs/pack-session-files.ts';
import type { SecretsBroker } from '../secrets/secrets-broker.ts';
import { createModelLoginAccess, createSessionSandbox } from '../sandbox/sandbox-wiring.ts';
import type { ModelLoginAccess } from '../sandbox/sandbox-wiring.ts';
import { createSharedEgressBridgeAuthority } from '../sandbox/remote-egress-bridge.ts';
import { listenAgentIngressSocket } from './backend-http.ts';
import { glimmervoidHomeDir } from '../config-store.ts';
import type { PackMcpServer } from '../../shared/contracts/pack.ts';
import type { CloneWaitOutcome } from '../repository-clone.ts';

interface BackendSessionRuntimeDependencies {
  config: GlimmervoidConfig;
  configStore: ConfigStore;
  getGitWorkspace: () => GitWorkspace | null;
  getBroadcastControl: () => ControlBroadcast | null;
  recordOutcome?: OutcomeRecorder;
  logger: Pick<Console, 'warn'>;
  ownsHome: boolean;
  getSecretsBroker?: () => Pick<SecretsBroker, 'holdForLaunch' | 'deniedLaunchNames'> | null;
  liveSessionNamesUsing: (accountId: string) => string[];
  githubUserToken: () => Promise<string | null>;
  onConfigSaved: (config: GlimmervoidConfig) => void;
  dashboardServer?: Server;
  packMcpServersFor?: (agentId: string, cwd: string) => Promise<PackMcpServer[]>;
  sharedPackMcpServersFor?: (agentId: string) => PackMcpServer[];
  waitForClone?: ((source: string, signal?: AbortSignal) => Promise<CloneWaitOutcome>) | null;
}

function buildSandboxForRuntime(dependencies: BackendSessionRuntimeDependencies, agentIngressServer: Server, getHookPort: () => number | null, modelLogins: ModelLoginAccess) {
  const sessionSandbox = createSessionSandbox({
    platform: process.platform,
    glimmervoidHome: glimmervoidHomeDir(),
    configPath: dependencies.configStore.configPath,
    agentIngressServer,
    listenIngressSocket: listenAgentIngressSocket,
    getIngressPort: getHookPort,
    getExtraAllowedHosts: () => dependencies.configStore.config.sandboxAllowedHosts ?? [],
    isWeakerNetworkIsolationOn: () => dependencies.configStore.config.sandboxWeakerNetworkIsolation === true,
    getAgentAccountFolders: () => (dependencies.configStore.config.agentAccounts ?? []).map((account) => account.folder),
    githubUserToken: dependencies.githubUserToken,
    modelLogins,
    logger: dependencies.logger,
  });
  const isSessionSandboxOn = dependencies.config.sessionSandbox === true;
  if (isSessionSandboxOn && sessionSandbox === null) throw new Error(`sessionSandbox is on, but sandboxed sessions run only on Linux and macOS (this machine is ${process.platform})`);
  const isolationForProject = (_project: ProjectEntry, sessionTempFolder: string | null): SessionIsolation | null => {
    if (!isSessionSandboxOn || sessionSandbox === null) return null;
    return { prepareSandbox: sessionSandbox.sandboxFor(sessionTempFolder, []) };
  };
  return { isolationForProject };
}

function createBackendSessionRuntime(dependencies: BackendSessionRuntimeDependencies) {
  const hookRouter = new HookRouter({ recordOutcome: dependencies.recordOutcome });
  const agentIngressServer = http.createServer();
  const getHookPort = (): number | null => {
    const address = agentIngressServer.address();
    if (!address || typeof address !== 'object' || !address.port) return null;
    return address.port;
  };

  const cliLaunch = selfLaunch('cli');
  const shimBinDir = glimmervoidStatePath('bin');
  const ghShimBinDir = glimmervoidStatePath('gh-bin');
  const { ownsHome } = dependencies;
  const ensureCommitSigningProgram = () => installCommitSigningShim({ binDir: shimBinDir, cliLaunch, ownsHome, log: dependencies.logger });
  const ensureGitCredentialProgram = () => installGitCredentialShim({ binDir: shimBinDir, cliLaunch, ownsHome, log: dependencies.logger });
  const ensureGhShimDir = () => installGhShim({ binDir: ghShimBinDir, cliLaunch, ownsHome, log: dependencies.logger });
  const commitSigningProgram = ensureCommitSigningProgram();
  const gitCredentialProgram = ensureGitCredentialProgram();
  const ghShimDir = ensureGhShimDir();
  const hostSigningKeys = createHostSigningKeyStore({ folder: glimmervoidStatePath(HOST_SIGNING_KEY_FOLDER_NAME) });
  const sshSigner = commitSigningProgram ? createSshSigner({ hostSigningKeys }) : null;
  const launchAgentCommand = (agent: string, agentArgs: string[]) => {
    const adapter = getAdapter(agent);
    const resolved = adapter ? commandFor(adapter) : null;
    if (!adapter || !resolved?.path) return null;
    const command = adapter.buildSpawnCommand({ platform: process.platform, resolved, settingsArgs: [], agentArgs });
    return { ...command, env: adapter.buildEnv(process.env, null) };
  };
  const agentAccounts = createAgentAccounts({
    accountsRoot: glimmervoidStatePath('agent-accounts'),
    configStore: dependencies.configStore,
    launchFor: launchAgentCommand,
    liveSessionNamesUsing: dependencies.liveSessionNamesUsing,
    onConfigSaved: dependencies.onConfigSaved,
    onChange: (accounts) => dependencies.getBroadcastControl()?.({ type: 'agent-accounts', accounts }),
  });
  void agentAccounts.refresh();
  let terminalColors: TerminalColors = DEFAULT_TERMINAL_COLORS;
  const setTerminalColors = (colors: TerminalColors) => { terminalColors = colors; };
  const packSessionFiles = createPackSessionFiles({ root: glimmervoidStatePath('pack-session-files') });
  const modelLogins = createModelLoginAccess(dependencies.logger);
  const sharedEgressAuthority = createSharedEgressBridgeAuthority();
  const { isolationForProject } = buildSandboxForRuntime(dependencies, agentIngressServer, getHookPort, modelLogins);
  const terminalKeeper = createTerminalKeeperConnection({ keepersFolder: glimmervoidStatePath('terminal-keeper'), ownsHome, dashboardServer: dependencies.dashboardServer ?? null, agentServer: agentIngressServer });
  const makeSession = createSessionFactory({
    terminalKeeper,
    isolationForProject,
    getPackAgentLaunch: packSessionFiles.launch,
    getSecretsBroker: dependencies.getSecretsBroker,
    commitSigningProgram: commitSigningProgram === null ? null : ensureCommitSigningProgram,
    gitCredentialProgram: gitCredentialProgram === null ? null : ensureGitCredentialProgram,
    ghShimDir: ghShimDir === null ? null : ensureGhShimDir,
    hostSigningKeys,
    configStore: dependencies.configStore,
    getConfig: () => dependencies.configStore.config,
    hookRouter,
    getHookPort,
    getGitWorkspace: dependencies.getGitWorkspace,
    resolveHookTools: (config) => resolveHookTools(config, { warn: dependencies.logger.warn.bind(dependencies.logger) }),
    getUserHooks: (projectId: string) => hooksForProject(dependencies.config.hooks, projectId),
    getTerminalColors: () => terminalColors,
    packMcpServers: dependencies.packMcpServersFor ?? null,
    sharedPackMcpServers: dependencies.sharedPackMcpServersFor ?? null, waitForClone: dependencies.waitForClone ?? null,
  });

  return { agentAccounts, agentIngressServer, modelLogins, sharedEgressAuthority, recheckSandboxLogins: () => { modelLogins.recheckAll(); }, getHookPort, ghShimDir, hookRouter, hostSigningKeys, makeSession, packSessionFiles, setTerminalColors, sshSigner, terminalKeeper };
}

export { createBackendSessionRuntime };
