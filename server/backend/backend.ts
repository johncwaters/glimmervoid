import { readPosthogReadConnection } from '../radar/core/radar-lane-core.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import { remoteListenerPortPath, resolveLocalPort } from '../core/remote-config.ts';
import os from 'node:os';
import path from 'node:path';
import { customAgentFingerprint, resolveAdapter, scanAgentCommands, setCustomAgents } from '../../session/adapters/index.ts';
import type { Session } from '../../session/sessions.ts';
import type { HintedCommand } from '../../session/core/session-routes.ts';
import { ABORT_CONFIG_SAVE, createConfigStore, DEFAULT_CONFIG, generateProjectId, ensureProjectIds, glimmervoidHomeDir, resolveConfigPath } from '../config-store.ts';
import { configNamesSession, configWithoutSession } from '../core/forget-session-core.ts';
import { reconcileOwnedPaths } from '../owned-paths-ledger.ts';
import type { GlimmervoidConfig } from '../config-store.ts';
import { createLifecycle } from '../server-lifecycle.ts';
import { execFileAsync, spawn } from '../child-process-safe.ts';
import { createAgentIngressApp, createBackendHttpApp, serveBoardPageFile } from './backend-http.ts';
import { isPlanGateEnabled } from '../../session/core/plan-gate-core.ts';
import { createLinkPreviewFetcher } from '../link-preview-fetcher.ts';
import { createHostUrlOpener } from '../host-url-opener.ts';
import { createAgentApiWiring } from '../agent-api-wiring.ts';
import { createFileClaims } from '../file-claims.ts';
import { STATES } from '../../shared/states.ts';
import { createWhiteboardWiring, WHITEBOARDS_FOLDER_NAME } from '../whiteboard/whiteboard-wiring.ts';
import { createReviewWiring, REVIEWS_FOLDER_NAME } from '../review/review-wiring.ts';
import type { ProvisionalBoardNaming } from '../whiteboard/whiteboard-wiring.ts';
import { createPageDrawer } from '../whiteboard/page-drawing.ts';
import { createChangeMapService, joinSessionRegistries } from '../change-map/change-map-wiring.ts';
import { createRemoteSetupWiring } from '../remote-setup-wiring.ts';
import type { AgentApiPort } from '../agent-api-wiring.ts';
import { configFileViewOf, readSettingsForAgent } from '../core/settings-readout-core.ts';
import { readPacksForAgent } from '../packs/pack-agent.ts';
import { createBackendWebSockets } from './backend-websockets.ts';
import type { ControlBroadcast } from './backend-websockets.ts';
import { createBackendShutdown } from './backend-shutdown.ts';
import { createBoardPackPreviews } from '../packs/pack-preview-server.ts';
import { createBackendTrust } from './backend-trust.ts';
import { createSessionEventWiring, persistSessionField } from '../session/session-event-wiring.ts';
import {
  carryWorktreeAcrossRecreate,
  createSessionRegistry,
  reconcileSessionWorktrees,
  runAutoResume,
} from '../session/session-registry.ts';
import { createBackendLanes } from './backend-lanes.ts';
import { createWatcherLink } from '../../cloud/link/watcher-link.ts';
import { startIdleStop } from '../idle-stop-wiring.ts';
import { isSessionBusy } from '../core/idle-stop-core.ts';
import { startGithubConnectionAlerts } from '../github-connection-alerts.ts';
import { createGithubSource } from '../github/github-source.ts';
import { startDiskAlerts } from '../disk-headroom.ts';
import { measureSessionTempFolders } from '../session-temp/session-temp.ts';
import { diskReserveBytes } from '../core/disk-headroom-core.ts';
import { configuredWorktreeRoot } from '../core/integration-branch-core.ts';
import { createRemoteWatcherStarter } from '../../cloud/link/remote-watcher-starter.ts';
import { createCommitSigning, createUnsignedCommitNotices, followingGithubConnection } from '../commit-signing.ts';
import { createHostReady } from '../ready-host.ts';
import { ensureDoorman, localDoormanUrl, retireLocalDoorman, whenLocalDoormanStops } from '../../cloud/doorman/ensure-doorman.ts';
import { clock, setOperatorTimezoneSource } from '../../shared/clock.ts';
import { DEVICE_PAIRING_PATH, NUDGES_PATH, OWNER_LINK_PATH } from '../../shared/contracts/watcher-link.ts';
import { loadOrCreateLinkSecret } from '../../cloud/link/link-secret.ts';
import { laneAccessConfigOf, NO_GITHUB_APP_GRANTS } from '../lanes/core/lane-permissions-core.ts';
import type { GithubAppGrants } from '../lanes/core/lane-permissions-core.ts';
import type { GithubUserGrant } from '../../shared/contracts/watcher-link.ts';
import type { BackendLaneOptions } from './backend-lanes.ts';
import type { AgentIngressDependencies } from './backend-http.ts';
import { decideWasActiveFlip, machineSkipsPermissionsByDefault, shouldStartAfterModify } from '../session/core/session-registry-core.ts';
import { createBackendHealth, resolveHeadroomReader } from './backend-health.ts';
import { createBackendNotifications } from './backend-notifications.ts';
import { createBackendControl } from './backend-control.ts';
import { createStudioReposStore } from '../board-session/studio-repos-store.ts';
import type { RaceLauncher } from '../race/race-launch.ts';
import { pruneOrphanedWargamesProjects } from '../wargames/wargames-launch.ts';
import type { WargamesLauncher } from '../wargames/wargames-launch.ts';
import { createBackendUpdateCheck } from './backend-update.ts';
import { normalizeManagedBy, normalizeUpdateChannel } from '../core/update-core.ts';
import { sendInstallReport } from '../install-report.ts';
import { detectInstallFlavor, removeRetiredCheckCache } from '../update-check.ts';
import type { CheckForUpdate } from './backend-update.ts';
import { createBackendSessionRuntime } from './backend-session-runtime.ts';
import { deleteLeftoverWorktreeTrash } from '../git/git-workspace.ts';
import { sweepReturnedWorktreeFolders } from '../leftover-sweeps.ts';
import { removalsJournalPath, trimRemovalJournalSync } from '../removal-journal.ts';
import { deleteRetiredGuardrailsFolders } from '../session-temp/retired-guardrails.ts';
import { warnWhenGitIsTooOld } from '../git/git-version.ts';
import { createOutcomesLane } from '../outcomes-wiring.ts';
import { createUpdateApplyLane } from '../update-apply.ts';
import { cleanPostTurnLeftovers, recheckRepositoriesTrackingReports } from '../post-turn-leftovers.ts';
import { trackedReportCleanupCommands } from '../../shared/post-turn-leftovers.ts';
import type { RepositoryTrackingReports } from '../../shared/post-turn-leftovers.ts';
import { errorMessage } from '../../shared/text.ts';
import { chooseRefinedSessionName } from '../../session/core/task-title-core.ts';
import { assetRoot, bundled, examplePacksDir, packageRoot, refuseUnstableSelfLaunches, resolveFnoxPath } from '../runtime-paths.ts';
import { createTelemetry } from '../telemetry.ts';
import { createSessionDisplays } from '../session/session-displays.ts';
import { createSessionPreviews } from '../session/session-previews.ts';
import { createCodemapService } from '../codemap/codemap-wiring.ts';
import { createCodemapClient } from '../codemap/codemap-client.ts';
import { createLandedBranches } from '../board-session/landed-branches.ts';
import { createBranchStepCards } from '../board-session/branch-wiring.ts';
import type { BranchWiring } from '../board-session/branch-wiring.ts';
import { studioHomeDir } from '../board-session/studio-main.ts';
import { migrateStudioToAcp, moveStudioToOneOrchestrator } from '../board-session/studio-migration.ts';
import { branchParentIdOf } from '../../shared/parent-link.ts';
import { createBoardAsks } from '../whiteboard/board-ask.ts';
import type { PostedAskCards } from '../whiteboard/board-ask.ts';
import type { ConversationQuestion } from '../../shared/contracts/session.ts';
import type { PostedQuestions } from '../../session/session-driver-asks.ts';
import { createDirector, isStudioSession } from '../board-session/director.ts';
import { createStudioPrCards } from '../board-session/studio-pr-cards.ts';
import { configuredIntegrationBranch } from '../core/integration-branch-core.ts';
import { createSessionDocsWiring } from '../session/session-docs-wiring.ts';
import { glimmervoidStatePath, prepareConfigFolder } from '../glimmervoid-state.ts';
import { COMMIT_SESSIONS_FOLDER_NAME, PROVENANCE_WRITER_FILE_NAME, createCommitSessions, createProvenanceWriterId } from '../commit-sessions.ts';
import { buildSettingsPayload, startLiveSettingsSources } from '../settings-payload.ts';
import { onTeamReviewEnvironmentChanged } from '../github/team-review-environment.ts';
import { glimmervoidHomeDir as resolveGlimmervoidHomeDir, isOperatorHomeUnderTest } from '../core/config-path-core.ts';
import { buildSetupSnapshot, decideIsDevInstall, parsePosthogReleaseId } from '../core/telemetry-core.ts';
import { promptContextReplyOf } from '../../session/core/refocus-core.ts';
import { DISPLAY_EXPLAIN_LINE } from '../../mcp/core/instructions.ts';
import { lookupWhy } from '../why-lookup.ts';
import { createSecretsBroker } from '../secrets/secrets-broker.ts';
import { createAgeStore } from '../secrets/age-store.ts';
import { createFnoxRunner } from '../secrets/fnox-runner.ts';
import { createWrittenSecretNames } from '../secrets/written-secret-names.ts';
import { SecretSource, vaultManagerOf } from '../../shared/contracts/secrets.ts';
import type { SecretSourceTestResult } from '../../shared/contracts/secrets.ts';
import { readEnvValues, writeEnvFile } from '../secrets/env-file.ts';
import { wireSecretsBroker } from '../secrets/secrets-wiring.ts';
import { createVerificationWiring } from '../verification/verification-wiring.ts';
import { resolveHostResourceProfile } from '../core/memory-admission-core.ts';
import { readMemoryHeadroom } from '../memory-probe.ts';
import { createHeavyCommandGate } from '../spawn-gate.ts';
import { createLoopGuardWiring } from '../session/loop-guard-wiring.ts';
import { createReactionsWiring } from '../reactions-wiring.ts';
import { legacyVaultCompanionPath, legacyWatcherLinkKeyPath, vaultCompanionPath, watcherLinkKeyPath } from '../secrets/core/secret-files-core.ts';
import { HANDOFF_FROM_PID_ENV } from '../core/home-lock-core.ts';
import { acquireHomeLockSync, claimBootHomeLock } from '../home-lock.ts';
import type { HomeLockHandle } from '../home-lock.ts';

interface CreateBackendOptions extends BackendLaneOptions {
  staticDir?: string | null;
  settingsDefaults?: Record<string, unknown>;
  checkForUpdate?: CheckForUpdate | null;
  onRestart?: (() => void) | null;
  exit?: (code?: number) => unknown;
  downloadUpdatesInBackground?: boolean;
  configReloadDebounceMs?: number;
  localPort?: number;
}

const AGENT_INGRESS_HOST = '127.0.0.1';

function createBackend(httpServer: Server, options: CreateBackendOptions = {}) {
  if (isOperatorHomeUnderTest(os.homedir(), process.env)) {
    throw new Error('createBackend refused to boot on the operator\'s Glimmervoid home under node:test; run tests through npm test or npm run test:files, which isolate GLIMMERVOID_HOME');
  }
  refuseUnstableSelfLaunches();
  const resolvedHomeDir = glimmervoidHomeDir();
  const homeLock = claimBootHomeLock(resolvedHomeDir)
    ?? acquireHomeLockSync({ homeDir: resolvedHomeDir, port: options.localPort ?? null, env: process.env });
  try {
    return initializeBackend(httpServer, options, homeLock);
  } catch (error) {
    homeLock.release();
    throw error;
  }
}

function initializeBackend(httpServer: Server, options: CreateBackendOptions, homeLock: HomeLockHandle) {
  const { staticDir = 'auto', settingsDefaults } = options;
  trimRemovalJournalSync(removalsJournalPath(glimmervoidHomeDir()), clock.nowMs());
  const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
    version: string;
    glimmervoid?: { posthogReleaseId?: unknown };
  };

  prepareConfigFolder({ configPath: resolveConfigPath(), glimmervoidHome: glimmervoidHomeDir() });
  const configStore = createConfigStore({ settingsDefaults, readTelemetryInstallId: () => telemetry.currentInstallId() });
  const { config } = configStore;
  setOperatorTimezoneSource(() => config.operatorTimezone);
  applyCustomAgents(config);
  void scanAgentCommands();
  const port = options.localPort ?? resolveLocalPort({ envPort: process.env.GLIMMERVOID_PORT, configPort: config.port, defaultPort: DEFAULT_CONFIG.port });
  homeLock.updatePort(port);
  const boundDashboardPort = (): number => {
    const address = httpServer.address();
    if (address === null || typeof address === 'string') return port;
    return address.port;
  };
  const updateHomeLockPortOnListen = (): void => { homeLock.updatePort(boundDashboardPort()); };

  const trust = createBackendTrust({
    localPort: port,
    remoteConfig: config.remote,
    env: process.env,
  });
  const {
    remote,
    bindDecision,
    remoteListenerPort,
    pageToken,
    allowedHosts,
    remoteAuth,
    tokenMatches,
    listenerPortsFor,
  } = trust;

  const serverBuild = `${packageJson.version}+${crypto.randomBytes(4).toString('hex')}`;

  const installFlavor = detectInstallFlavor(packageRoot).flavor;
  let broadcastSettings: (() => void) | null = null;
  let githubUserCredentialOfLink: () => Promise<GithubUserGrant | null> = async () => null;
  const githubSource = createGithubSource({ userCredential: () => githubUserCredentialOfLink() });
  const telemetry = createTelemetry({
    config,
    env: process.env,
    stateFilePath: path.join(glimmervoidHomeDir(), 'telemetry.json'),
    pendingCrashFilePath: path.join(glimmervoidHomeDir(), 'telemetry-pending-crash.json'),
    packageRoot,
    version: packageJson.version,
    installFlavor,
    isBundled: bundled,
    isDevInstall: decideIsDevInstall({
      installFlavor,
      isBundled: bundled,
      homeDir: glimmervoidHomeDir(),
      defaultHomeDir: resolveGlimmervoidHomeDir(os.homedir(), {}),
    }),
    releaseId: parsePosthogReleaseId(packageJson.glimmervoid?.posthogReleaseId),
    getActiveSessionCount: () => sessions.size + agentSessions.size,
    takeWatcherRollup: () => watcherLink.takeRollup(),
    takeWorstLoopLagP99Ms: () => outcomes.takeWorstLoopLagP99Ms(),
    readSetupSnapshot: async () => buildSetupSnapshot(configStore.config, (await githubSource.current()).kind),
    onInstallIdChange: () => broadcastSettings?.(),
  });
  telemetry.watchForCrashes();
  telemetry.startRemoteSwitchChecks();
  void telemetry.sendPendingCrash();

  const outcomes = createOutcomesLane();
  const recordOutcome = outcomes.record;

  let broadcastControl: ControlBroadcast | null = null;
  let removeExitedSession: ((id: string) => void) | null = null;
  let closeSession: ((id: string) => Promise<{ ok: boolean; error?: string }>) | null = null;
  let raceLauncher: RaceLauncher | null = null;
  let wargamesLauncher: WargamesLauncher | null = null;
  let branchLauncher: BranchWiring | null = null;
  let agentApi: AgentApiPort | null = null;
  let gitWorkspace: ReturnType<typeof createBackendLanes>['gitWorkspace'] | null = null;
  warnWhenGitIsTooOld({ log: console });
  const sessionRuntime = createBackendSessionRuntime({
    config,
    configStore,
    getGitWorkspace: () => gitWorkspace,
    getSecretsBroker: () => secretsBroker,
    githubUserToken: async () => (await githubUserCredentialOfLink())?.token ?? null,
    packMcpServersFor: (agentId, cwd) => laneAssembly.packStore.mcpServersForSession(agentId, cwd),
    sharedPackMcpServersFor: (agentId) => laneAssembly.packStore.sharedMcpServers(agentId),
    offloadQuestions: (sessionId, questions, answered) => offloadStudioQuestions(sessionId, questions, answered),
    getBroadcastControl: () => broadcastControl,
    recordOutcome,
    logger: console,
    ownsHome: homeLock.mode !== 'shared',
    liveSessionNamesUsing: (accountId) => laneAssembly.allLiveSessions()
      .filter((session) => session.accountIdInUse === accountId || configStore.config.projects.some((project) => project.id === session.id && project.accountId === accountId))
      .map((session) => session.name),
    onConfigSaved: (freshConfig) => applyConfigReload(freshConfig),
  });
  const { agentAccounts, agentIngressServer, getHookPort, ghShimDir, hookRouter, hostSigningKeys, makeSession, packSessionFiles, setTerminalColors, sshSigner } = sessionRuntime;
  const hostResourceProfile = resolveHostResourceProfile(os.totalmem());
  const heavyCommandGate = createHeavyCommandGate({
    maxSlots: hostResourceProfile.heavyCommandSlots,
    defaultLeaseTtlMs: hostResourceProfile.leaseTtlMs,
  });

  const agentIngressDependencies: AgentIngressDependencies = {
    allowedHosts,
    hookRouter,
    getSession: (glimmervoidId) => laneAssembly.findLiveSession(glimmervoidId),
    getUsage: () => usage,
    refocusContextFor: (glimmervoidId) => ({
      taskTitle: getSessionAny(glimmervoidId)?.refocusTaskTitle ?? null,
    }),
    takePromptSupervision: (glimmervoidId, { opensTurn }) => {
      const session = getSessionAny(glimmervoidId);
      const replyShape = session?.promptContextReply() ?? null;
      if (!session || !replyShape) return null;
      const isConnectedToBoard = whiteboards.isConnected(glimmervoidId);
      const mayRun = (command: HintedCommand) => (agentApi?.refuseRole(session, command) ?? null) === null;
      const keepsHint = (command: HintedCommand) => mayRun(command) && !(command === 'whiteboard' && isConnectedToBoard);
      const promptMessages = [...session.takePromptNotes(keepsHint), whiteboards.takeBoardNotice(glimmervoidId, session.path), opensTurn && (agentApi?.refuseRole(session, 'display') ?? null) === null ? DISPLAY_EXPLAIN_LINE : null];
      const deliverable = promptMessages.filter((promptMessage) => promptMessage !== null);
      return deliverable.length === 0 ? null : promptContextReplyOf(replyShape, deliverable.join('\n\n'));
    },
    getAgentApi: () => agentApi,
    getWargames: () => laneAssembly.wargames,
    getWhiteboardAssets: () => whiteboards.assets,
    getWhiteboardLayouts: () => whiteboards.layouts,
    getPrActionReports: () => laneAssembly.prFlows,
    sshSigner,
    githubUserCredential: () => githubUserCredentialOfLink(),
    recordOutcome,
    isPlanGateOn: () => isPlanGateEnabled(configStore.config.planGate),
    heavyCommandGate,
    heavyPreToolHoldMs: hostResourceProfile.preToolHoldMs,
    logger: console,
  };
  const frameSecret = crypto.randomBytes(32);
  const boardPackPreviews = createBoardPackPreviews({ env: process.env, homeDir: glimmervoidHomeDir(), pagesDir: path.join(glimmervoidHomeDir(), 'pack-previews') });
  const app = createBackendHttpApp({
    ...agentIngressDependencies,
    staticDir,
    remote,
    remoteAuth,
    listenerPortsFor,
    pageToken,
    remoteListenerPort,
    tokenMatches,
    openUrlOnHost: createHostUrlOpener(),
    startCliSession: (input) => laneAssembly.packLaunchers.startCliSession({
      ...input,
      skipsPermissionsByDefault: machineSkipsPermissionsByDefault(configStore.config),
    }),
    isLinkPreviewEnabled: () => config.linkPreviews !== false,
    fetchLinkPreview: createLinkPreviewFetcher(),
    getPackFile: (packName, fingerprint, filePath) => laneAssembly.packStore.servableFile(packName, fingerprint, filePath),
    packPreviews: boardPackPreviews,
    getWhiteboardFiles: () => whiteboards.handleOperator,
    previewPortOf: (sessionId) => sessionPreviews.portOf(sessionId),
    frameSecret,
  });
  agentIngressServer.on('request', createAgentIngressApp(agentIngressDependencies));
  agentIngressServer.listen(0, AGENT_INGRESS_HOST);
  agentIngressServer.unref();
  httpServer.once('close', () => {
    agentIngressServer.close();
    agentIngressServer.closeAllConnections();
    agentAccounts.stop();
  });

  const webSockets = createBackendWebSockets({
    remote,
    remoteAuth,
    remoteListenerPort,
    allowedHosts,
    listenerPortsFor,
    tokenMatches,
    hasOtherUpgradeListener: httpServer.listenerCount('upgrade') > 0,
    getSession: getSessionAny,
    recordOutcome,
    logger: console,
  });
  const {
    controlWss,
    onControlConnection,
    dataWss,
    controlReplayLog,
    sessionDataClients,
    sessionViewerStates,
    lastTerminalViewerLeftAtMs,
    broadcastControl: broadcastControlFromWebSockets,
    closeSessionDataClients,
    viewerControlClientCount,
    noteStudioShown,
    studioViewerState,
    isViewerConnected,
  } = webSockets;
  function forgetSessionInSavedOrder(sessionId: string) {
    if (!configNamesSession(config, sessionId)) return;
    configStore.saveAsync((savedConfig) => {
      if (!configNamesSession(savedConfig, sessionId)) return ABORT_CONFIG_SAVE;
      Object.assign(savedConfig, configWithoutSession(savedConfig, sessionId));
      return undefined;
    })
      .then((saved) => { if (saved) Object.assign(config, configWithoutSession(saved, sessionId)); })
      .catch((error: unknown) => console.warn(`[config] Failed to drop a removed session from sessionOrder and pairings: ${errorMessage(error)}`));
  }
  broadcastControl = (message) => {
    broadcastControlFromWebSockets(message);
    if (message.type !== 'session-removed' || typeof message.id !== 'string') return;
    void whiteboards.forgetSession(message.id);
    void reviews.forgetSession(message.id);
    verification.forgetSession(message.id);
    heavyCommandGate.releaseSession(message.id);
    laneAssembly.sessionReview.forgetSession(message.id);
    sessionPreviews.forget(message.id);
    sessionDisplays.forget(message.id);
    forgetSessionInSavedOrder(message.id);
  };
  const sessionDocs = createSessionDocsWiring({ broadcastControl: broadcastControlFromWebSockets });
  const sessionPreviews = createSessionPreviews({ broadcastControl: broadcastControlFromWebSockets, isSessionLive: (sessionId) => getSessionAny(sessionId) !== null });
  const sessionDisplays = createSessionDisplays({ broadcastControl: broadcastControlFromWebSockets, isSessionLive: (sessionId) => getSessionAny(sessionId) !== null, ingestImage: (sourcePath, sessionId) => whiteboards.assets.ingestFile(sourcePath, sessionId) });
  const studioRepoPathOf = (sessionId: string): string | null => {
    const visitedIds = new Set<string>();
    let session = getSessionAny(sessionId);
    while (session && !visitedIds.has(session.id)) {
      if (isStudioSession(session)) return session.path;
      visitedIds.add(session.id);
      session = session.parent ? getSessionAny(session.parent.sessionId) : null;
    }
    return null;
  };
  const isInStudio = (sessionId: string): boolean => studioRepoPathOf(sessionId) !== null;
  const studioMapBoardIdOf = async (sessionId: string): Promise<string | null> => {
    const studioRepoPath = studioRepoPathOf(sessionId);
    return studioRepoPath === null ? null : codemap.mapBoardIdOfRepo(studioRepoPath);
  };
  const whiteboards = createWhiteboardWiring({
    boardsRoot: glimmervoidStatePath(WHITEBOARDS_FOLDER_NAME),
    displayAssetIds: () => sessionDisplays.assetIds(),
    broadcastControl: broadcastControlFromWebSockets,
    reportBoardOpened: (report) => telemetry.capture('board_opened', report),
    codeContextOf: (sessionId) => {
      const session = getSessionAny(sessionId);
      return session ? { root: session.effectiveCwd(), buildChangeMap: () => changeMaps.build(session) } : null;
    },
    projectOf: (sessionId) => getSessionAny(sessionId)?.path ?? null,
    parentIdOf: (sessionId) => getSessionAny(sessionId)?.parent?.sessionId ?? null,
    onBoardNamedProvisionally: (naming) => nameProvisionalBoard(naming),
    codemapNoticeOf: (project) => codemap.noticeOf(project),
    studioBoardIdOf: studioMapBoardIdOf,
    reachesCodeMap: isInStudio,
    dashboardOrigin: () => webSockets.dashboardOrigin() ?? `http://localhost:${boundDashboardPort()}`,
    drawPage: createPageDrawer({ servePageFile: (request, response, assetId, memberPath) => serveBoardPageFile(request, response, whiteboards.assets, assetId, memberPath) }),
  });
  const studioRepos = createStudioReposStore({ filePath: path.join(glimmervoidHomeDir(), 'studio-repos.json'), logger: console });
  const codemap = createCodemapService({ detectDefaultBranch: (probe) => assembledGitWorkspace.detectDefaultBranch(probe), whiteboards, mapBoardFilePath: glimmervoidStatePath('codemap-board.json'), perRepoMapBoardsFilePath: glimmervoidStatePath('codemap-boards.json'), areas: studioRepos, isMappedDir: (repoDir) => repoDir !== studioHomeDir(), isAreaIdle: (repoDir) => !allLiveSessions().some((session) => branchParentIdOf(session.parent) !== null && session.path === repoDir && !session._destroyed), configuredMainlineBranch: () => configuredIntegrationBranch(configStore.config), homeDir: glimmervoidHomeDir(),
    changesOfSession: async (sessionId) => {
      const session = getSessionAny(sessionId);
      if (!session) return null;
      const changeMap = await changeMaps.build(session);
      return { name: session.name, repos: changeMap.repos.map((repo) => ({ root: repo.root, paths: repo.files.map((file) => file.path) })) };
    },
  });
  const boardAsks = createBoardAsks({
    boards: whiteboards,
    sessionNameOf: (sessionId) => getSessionAny(sessionId)?.name ?? null,
    mapOf: (repoDir, sessionId, paths) => (repoDir === studioHomeDir() ? codemap.boxesOfStudioPaths(sessionId, paths) : codemap.boxesOfSession(repoDir, sessionId, paths)),
    sendToSession: (sessionId, text) => {
      const session = getSessionAny(sessionId);
      if (!session) return { ok: false, error: 'The session that asked is gone.' };
      const queued = session.queueChatMessage(text, [], 'board-answer');
      if (!queued.ok) return { ok: false, error: queued.error };
      session.resumeIfSnoozed();
      return { ok: true };
    },
    onPosted: (posted) => void triagePostedAsks(posted),
    onAnswered: (answered) => {
      const asker = askerOf(answered.sessionId);
      if (asker && director) void director.noteAnswered({ boardId: answered.boardId, asker, question: answered.question, answer: answered.answer, answeredBy: 'operator' });
    },
  });
  const askerOf = (sessionId: string) => {
    const session = getSessionAny(sessionId);
    if (!session) return null;
    return { id: session.id, name: session.name, path: session.path, isBranch: branchParentIdOf(session.parent) !== null };
  };
  const triagePostedAsks = async (posted: PostedAskCards): Promise<void> => {
    const asker = askerOf(posted.sessionId);
    const waitingAskIds = asker && director ? await director.triageAsks({ boardId: posted.boardId, asker, askIds: posted.askIds }) : posted.askIds;
    const waitingQuestions = posted.questions.filter((_question, index) => waitingAskIds.includes(posted.askIds[index] ?? ''));
    if (!posted.raisesNote || waitingQuestions.length === 0) return;
    getSessionAny(posted.sessionId)?.raiseAttention('question-posted', `Asked on the map: ${waitingQuestions.join(' ')}`);
  };
  const offloadStudioQuestions = async (sessionId: string, questions: readonly ConversationQuestion[], answered: AbortSignal): Promise<PostedQuestions> => {
    const session = getSessionAny(sessionId);
    if (!session) return { ok: false, reason: 'session-gone' };
    return boardAsks.postMany(session, questions.map((question) => ({ question: question.question, options: question.options.map((option) => option.label) })), answered);
  };
  const reviews = createReviewWiring({
    reviewsRoot: glimmervoidStatePath(REVIEWS_FOLDER_NAME),
    broadcastControl: broadcastControlFromWebSockets,
    findSession: (sessionId) => getSessionAny(sessionId),
  });

  const sessions = new Map<string, Session>();
  const agentSessions = new Map<string, Session>();
  const fileClaims = createFileClaims({ findLiveSession: (sessionId) => allLiveSessions().find((session) => session.id === sessionId && session.state !== STATES.DONE && session.state !== STATES.FAILED) ?? null });
  const changeMaps = createChangeMapService({ sessions: joinSessionRegistries(sessions, agentSessions), scanFiles: createCodemapClient().scanFiles, claimsByOthersOf: fileClaims.claimsByOthersOf });
  const verification = createVerificationWiring({
    getVerificationConfig: () => configStore.config.verification,
    builtInChecks: { outcomesOf: async (session, commitSha) => [...(isInStudio(session.id) ? await codemap.builtInChecksOf(session, commitSha) : []), ...await whiteboards.layoutChecksOf(session.id)], requiredIdsOf: async (session) => (isInStudio(session.id) ? codemap.requiredCheckIdsOf(session) : []), freshnessOf: (session) => whiteboards.layoutFreshnessOf(session.id) },
    isSessionSandboxOn: () => configStore.config.sessionSandbox === true,
    broadcastControl: broadcastControlFromWebSockets,
    heavyCommandGate,
    testConcurrency: hostResourceProfile.testConcurrency,
    logger: console,
  });
  const loopGuard = createLoopGuardWiring({ getLoopGuardConfig: () => configStore.config.loopGuard, logger: console });
  const reactions = createReactionsWiring({ readReactions: () => configStore.config.reactions, logger: console });
  const health = createBackendHealth({
    sessions,
    getAllSessions: () => allLiveSessions(),
    sessionDataClients,
    sessionViewerStates,
    lastTerminalViewerLeftAtMs,
    studioViewerState,
    getMemoryGateStatus: () => laneAssembly.memoryAdmission.gateStatus(),
    idleHibernation: {
      idleHibernateMs: hostResourceProfile.idleHibernateMs,
      headroomFloorBytes: hostResourceProfile.headroomFloorBytes,
      readHeadroom: () => resolveHeadroomReader(readMemoryHeadroom)(),
    },
    controlWss,
    viewerControlClientCount,
    dataWss,
    broadcastControl,
    logger: console,
  });
  const { buildHealthSnapshot, healthInterval } = health;

  const notifications = createBackendNotifications({
    config,
    sessions,
    controlWss,
    onControlConnection,
    viewerControlClientCount,
    dataWss,
    broadcastControl,
    recordOutcome,
    logger: console,
  });
  const {
    acknowledgeSeenAlert,
    heartbeat,
    investigationSessions,
    notificationManager,
    reviewSessions,
    telegramChannel,
    telegramOutbox,
  } = notifications;

  function getSessionAny(id: string): Session | null {
    return sessions.get(id) || agentSessions.get(id) || null;
  }

  const provenanceWriterId = createProvenanceWriterId(glimmervoidStatePath(PROVENANCE_WRITER_FILE_NAME), console);
  let githubAppGrantsOfLink: GithubAppGrants = NO_GITHUB_APP_GRANTS;
  const githubAppGrants: GithubAppGrants = {
    tokenFor: (owner) => githubAppGrantsOfLink.tokenFor(owner),
    tokens: () => githubAppGrantsOfLink.tokens(),
    hasAny: () => githubAppGrantsOfLink.hasAny(),
  };
  const laneAssembly = createBackendLanes({
    packVault: {
      source: () => {
        const source = vaultSourceFor(config.vault?.lookIn);
        return source.success ? source.data : null;
      },
      read: (source, name) => fnoxRunner.read(source, name),
      saveToAgeFile: (name, value) => fnoxRunner.saveToAgeFile(name, value),
    },
    config,
    rebaseSigningArgs: hostSigningKeys.serverSigningArgsFor,
    frameSecret,
    githubAppGrants,
    githubUserCredential: () => githubUserCredentialOfLink(),
    githubSource,
    appVersion: packageJson.version,
    provenanceWriterId,
    configStore,
    sessions,
    agentSessions,
    reviewSessions,
    investigationSessions,
    closeSessionDataClients,
    hookRouter,
    getHookPort,
    dashboardPort: boundDashboardPort,
    broadcastControl,
    onControlConnection,
    viewerControlClientCount,
    isViewerConnected,
    options,
    notificationManager,
    telemetry,
    logger: console,
    renameSessionFromTaskTitle,
    operatorSessionNames: () => [...sessions.values()].map((session) => session.name),
    retitleProvisionalBoard: whiteboards.retitleProvisionalBoard,
    packSessionFiles,
  });
  const {
    allLiveSessions,
    branchGc,
    gitWorkspace: assembledGitWorkspace,
    gitWorkspaceSync,
    posthog,
    recordLane,
    spawnGate,
    attachSessionPrLink,
    teamReview,
    myPrs,
    packStore,
    community,
    traceChangeBroadcast,
    traceWiring,
    uploadsWiring,
    usage,
  } = laneAssembly;
  gitWorkspace = assembledGitWorkspace;
  const director = traceWiring ? createDirector({
    spawnLane: laneAssembly.directorLaneSpawn,
    drainTrace: traceWiring.drainSession,
    readTracePage: traceWiring.readTracePage,
    digestsPath: path.join(glimmervoidHomeDir(), 'director-digests.json'),
    announceDigest: (sessionId) => broadcastControlFromWebSockets({ type: 'director-digest-kept', id: sessionId }),
    tellOrchestrator: (branchId, text) => {
      if (agentApi?.tellParent(branchId, text)) return;
      const orchestratorId = branchParentIdOf(getSessionAny(branchId)?.parent);
      const orchestrator = orchestratorId === null ? null : getSessionAny(orchestratorId);
      const queued = orchestrator?.queueChatMessage(text, []) ?? null;
      if (queued?.ok && laneAssembly.budgetHoldReason() === null) orchestrator?.resumeIfSnoozed();
      if (!queued?.ok) console.warn(`[director] the Orchestrator was not told about ${branchId}: ${queued?.error ?? 'it is gone'}`);
    },
    boards: whiteboards,
    questions: {
      asksOf: boardAsks.asksOf,
      openAsksOf: boardAsks.openAsksOf,
      applyTriage: boardAsks.applyTriage,
      waitingQuestionsOf: async (sessionId) => {
        const session = getSessionAny(sessionId);
        return session ? boardAsks.waitingQuestionsOf(session) : null;
      },
      withdrawAsker: boardAsks.withdrawAsker,
    },
    memoryOf: (projectPath) => agentApi?.memoryEntriesOf(projectPath) ?? Promise.resolve([]),
  }) : null;
  if (director && traceWiring) traceWiring.on('trace-appended', (appended) => director.onTraceAppended(appended));
  const vaultSourceFor = (lookIn: unknown) => {
    const manager = vaultManagerOf(config.vault);
    return SecretSource.safeParse(manager === 'age' ? { manager } : { manager, lookIn });
  };
  const ageStore = createAgeStore({ glimmervoidHome: glimmervoidHomeDir() });
  const testSecretSource = async (lookIn: string): Promise<SecretSourceTestResult> => {
    const source = vaultSourceFor(lookIn);
    if (!source.success) return { ok: false, message: source.error.issues[0]?.message ?? 'Glimmervoid cannot use that vault', detail: '' };
    if (source.data.manager === 'age') return ageStore.test();
    return fnoxRunner.test(source.data);
  };
  for (const retiredCompanionFile of [vaultCompanionPath(glimmervoidHomeDir()), legacyVaultCompanionPath(glimmervoidHomeDir())]) {
    fs.promises.rm(retiredCompanionFile, { force: true }).catch((error: unknown) => console.warn(`[vault] could not remove the retired companion file ${retiredCompanionFile}: ${errorMessage(error)}`));
  }
  const fnoxRunner = createFnoxRunner({ fnoxPath: resolveFnoxPath(), runsRoot: path.join(glimmervoidHomeDir(), 'fnox-runs'), ageFile: ageStore, environment: process.env });
  const secretsBroker = createSecretsBroker({
    readSecrets: () => config.secrets,
    currentSource: () => {
      const source = vaultSourceFor(config.vault?.lookIn);
      return source.success ? source.data : null;
    },
    readSecret: fnoxRunner.read,
    saveToAgeFile: fnoxRunner.saveToAgeFile,
    removeFromAgeFile: fnoxRunner.removeFromAgeFile,
    listAgeFileNames: ageStore.storedNames,
    writeEnvFile,
    readEnvValues,
    writtenNames: createWrittenSecretNames({ filePath: path.join(glimmervoidHomeDir(), 'env-file-names.json') }),
    telemetry,
    writeSecrets: async (mutate) => {
      const saved = await configStore.saveAsync((savedConfig) => {
        const nextSecrets = mutate(savedConfig.secrets);
        if (!nextSecrets) return ABORT_CONFIG_SAVE;
        savedConfig.secrets = nextSecrets;
        return undefined;
      });
      if (!saved) return false;
      config.secrets = saved.secrets;
      return true;
    },
  });
  const secretsWiring = wireSecretsBroker({ broker: secretsBroker, findSession: getSessionAny, broadcastControl: broadcastControlFromWebSockets });
  agentApi = createAgentApiWiring({
    config,
    agentSessions,
    listAllSessions: () => allLiveSessions(),
    listBoardSessions: () => [...sessions.values(), ...agentSessions.values()],
    makeSession,
    wireSessionEvents: (session: Session) => wireSessionEvents(session),
    closeSessionDataClients,
    broadcastControl,
    spawnGate,
    memoryAdmission: laneAssembly.memoryAdmission,
    budgetHoldReason: laneAssembly.budgetHoldReason,
    readBudgetHoldReason: laneAssembly.readBudgetHoldReason,
    recordLane,
    sessionDocs,
    operatorState: {
      requestReview: (reference) => teamReview.requestReview(reference),
      teamReviewStatus: () => teamReview.getStatus(),
      myPrsStatus: () => myPrs.getStatus(),
      readSettings: (request) => readSettingsForAgent(request, configFileViewOf(configStore.configPath, config, process.env, configStore.secretsFileKeys())),
      readPacks: (request) => readPacksForAgent(request, {
        homeDir: glimmervoidHomeDir(), env: process.env, examplePacksDir,
        packRows: () => laneAssembly.packStore.statusFrame().packs, isApproved: (fingerprint) => laneAssembly.packStore.isApproved(fingerprint), dashboardPort: boundDashboardPort,
        isRequestDismissed: (packName) => laneAssembly.packStore.isRequestDismissed(packName), reopenRequest: (packName) => laneAssembly.packStore.reopenRequest(packName),
        sources: laneAssembly.packSources,
      }),
      previewPackPage: (packDir) => boardPackPreviews.pageFor(packDir, path.basename(packDir)),
    },
    whiteboards,
    lookupWhy: (request) => lookupWhy(request),
    reviewComments: reviews,
    repoClones: assembledGitWorkspace,
    secrets: secretsBroker,
    races: laneAssembly.races,
    startRace: (spec, permissions) => (raceLauncher ? raceLauncher.start(spec, permissions) : Promise.resolve({ ok: false as const, error: 'Races are not running' })),
    wargames: laneAssembly.wargames,
    startWargames: (spec, permissions) => (wargamesLauncher ? wargamesLauncher.start(spec, permissions) : Promise.resolve({ ok: false as const, error: 'Wargames is not running' })),
    startBranch: (request) => (branchLauncher ? branchLauncher.spawn(request) : Promise.resolve({ ok: false as const, error: 'Studio branches are not running' })),
    wakesFilePath: glimmervoidStatePath('wakes.json'),
    memoryFilePath: glimmervoidStatePath('memory.json'),
    fileClaims,
    sessionPreviews,
    sessionDisplays,
    verification,
    codemap,
    boardAsks,
    logger: console,
  });
  const remoteSetup = createRemoteSetupWiring({
    config,
    agentSessions,
    makeSession,
    wireSessionEvents: (session: Session) => wireSessionEvents(session),
    closeSessionDataClients,
    broadcastControl,
    spawnGate,
    recordLane,
    setupRootDir: path.join(glimmervoidHomeDir(), 'remote-setup'),
    skillSourceDir: path.join(assetRoot, 'session', 'remote-setup'),
  });

  let flushPendingSessionStatus: () => void = () => {};
  const wireSessionStatusEvents = createSessionEventWiring({
    configStore,
    config,
    recordLane,
    usage,
    broadcastControl,
    telegramChannel,
    notificationManager,
    attachSessionPrLink,
    traceWiring,
    verification,
    loopGuard,
    reactions,
    commitSessions: createCommitSessions({
      storeRoot: glimmervoidStatePath(COMMIT_SESSIONS_FOLDER_NAME),
      logger: console,
      writerIdFn: provenanceWriterId,
      unsignedCommitNotices: createUnsignedCommitNotices({ store: hostSigningKeys, notify: (name, category, message) => { notificationManager.trigger(name, category, message); } }),
    }),
    pushProvenanceNotes: (repoDir: string) => assembledGitWorkspace.pushProvenanceNotes(repoDir),
    taskTitleRefiner: laneAssembly.taskTitleRefiner,
    director,
    starHint: laneAssembly.starHint,
    closeSessionDataClients,
    removeExitedSession: (id: string) => removeExitedSession?.(id),
    telemetry,
    registerStatusFlusher: (flush) => { flushPendingSessionStatus = flush; },
    logger: console,
  });

  const studioPrCards = createStudioPrCards({
    store: laneAssembly.githubStore.laneStore,
    studioSessions: () => allLiveSessions().filter((session) => studioRepoPathOf(session.id) !== null),
    studioBoardIdOf: studioMapBoardIdOf,
    anchorBoxIdOf: (sessionId) => getSessionAny(sessionId)?.parent?.box?.id ?? null,
    boards: whiteboards,
    logger: console,
  });

  const branchStepCards = createBranchStepCards({ boards: whiteboards, mapBoardIdOfRepo: (repoDir) => codemap.mapBoardIdOfRepo(repoDir), warn: (message) => console.warn(message) });
  const landedBranches = createLandedBranches({ findSession: getSessionAny, closeBranch: async (branchId) => closeSession ? closeSession(branchId) : { ok: false, error: 'the control handlers are not ready' }, logger: console });

  function wireSessionEvents(session: Session): void {
    wireSessionStatusEvents(session);
    codemap.attachSession(session);
    if (branchParentIdOf(session.parent) !== null) {
      codemap.noteBranchesChanged();
      session.on('teardown', () => codemap.noteBranchesChanged());
    }
    landedBranches.attachSession(session);
    branchStepCards.attachSession(session);
    laneAssembly.races.attachSession(session);
    const noteIfBusy = (): void => {
      if (isSessionBusy(session)) idleStop.noteBusy();
    };
    session.on('state-change', noteIfBusy);
    session.on('agents-change', noteIfBusy);
    session.on('exit', () => heavyCommandGate.releaseSession(session.id));
    session.on('teardown', () => heavyCommandGate.releaseSession(session.id));
    session.on('pr-links-change', studioPrCards.syncSoon);
    agentApi?.watchSessionWakes(session);
    agentApi?.linkBranchSession(session);
    secretsWiring.seedSessionMasks(session);
  }

  const sessionRegistry = createSessionRegistry({
    httpServer,
    sessions,
    config,
    configStore,
    makeSession,
    wireSessionEvents,
    closeSessionDataClients,
    notificationManager,
    broadcastControl,
    applySettingsReload,
    spawnGate,
    gitWorkspaceSync,
    reconcileSessionWorktrees,
    carryWorktreeAcrossRecreate,
    ensureProjectIds,
    resolveAgentId: (agent: string | null | undefined) => {
      const requested = typeof agent === 'string' ? agent.trim() : '';
      if (requested !== '' && (configStore.config.acpAgents ?? []).some((row) => row.id === requested)) return requested;
      const adapter = resolveAdapter(agent);
      if (!adapter) throw new Error('Default agent adapter is unavailable');
      return adapter.id;
    },
    agentFingerprintOf: (agentId: string) => {
      const acpRow = (configStore.config.acpAgents ?? []).find((row) => row.id === agentId);
      if (acpRow) return JSON.stringify(acpRow);
      return customAgentFingerprint(agentId);
    },
    logger: console,
  });
  const { cleanupSeatDirs: cleanupOrphanedWargamesSeatDirs } = pruneOrphanedWargamesProjects({
    configStore,
    config,
    logger: console,
  });
  moveStudioToOneOrchestrator({ config, configStore, studioHome: studioHomeDir(), studioReposFilePath: path.join(glimmervoidHomeDir(), 'studio-repos.json'), logger: console });
  migrateStudioToAcp({ config, configStore, tracesDir: glimmervoidStatePath('traces'), logger: console });
  void codemap.removePerRepoMapBoards();
  sessionRegistry.initialize();
  const reconcileProjectsOnReload = sessionRegistry.applyConfigReload;

  const bootWork: Promise<unknown>[] = [
    cleanupOrphanedWargamesSeatDirs,
    whiteboards.forgetClosedSessions((sessionId) => getSessionAny(sessionId) === null),
    whiteboards.fileUnfiledBoards(),
    whiteboards.followLinkedFolders(),
    deleteRetiredGuardrailsFolders(glimmervoidHomeDir()),
    deleteLeftoverWorktreeTrash(config.projects.map((project) => configuredWorktreeRoot(config, project.path)), console),
    reconcileOwnedPaths({
      ledger: laneAssembly.ownedPaths,
      configuredSessionIds: new Set(config.projects.map((project) => project.id)),
      git: laneAssembly.gitWorkspace,
      shareList: config.worktree?.share ?? DEFAULT_CONFIG.worktree.share,
      projectPaths: config.projects.map((project) => project.path),
    }).then(() => sweepReturnedWorktreeFolders({
      worktreeRoots: config.projects.map((project) => configuredWorktreeRoot(config, project.path)),
      journalPath: removalsJournalPath(glimmervoidHomeDir()),
      ledger: laneAssembly.ownedPaths,
    })),
  ];
  laneAssembly.startRuntimeLanes();

  function applyCustomAgents(sourceConfig: GlimmervoidConfig): void {
    for (const shadowedId of setCustomAgents(sourceConfig.customAgents ?? [])) {
      console.warn(`[glimmervoid] customAgents entry "${shadowedId}" is ignored: a built-in agent now has that id; rename the entry to keep using it`);
    }
  }

  function applyConfigReload(newConfig: GlimmervoidConfig): void {
    applyCustomAgents(newConfig);
    reconcileProjectsOnReload(newConfig);
    void laneAssembly.packLaunchers.refresh();
  }

  function nameProvisionalBoard({ boardId, provisionalTitle, sessionId, cardTitle, caption }: ProvisionalBoardNaming): void {
    const session = getSessionAny(sessionId);
    void laneAssembly.taskTitleRefiner.nameBoard({
      boardId, provisionalTitle, sessionId, cardTitle, caption, sessionName: session?.name ?? null, taskTitle: session?.taskTitle ?? null,
    });
  }

  function renameSessionFromTaskTitle(session: Session, proposedName: string): void {
    if (sessions.get(session.id) !== session) return;
    const sessionName = chooseRefinedSessionName({
      currentName: session.name, projectFolderName: path.basename(session.path), proposedName,
      takenNames: [...sessions.values()].map((other) => other.name),
    });
    if (!sessionName || sessionName === session.name) return;
    const checkedAutoName = session.name;
    const freshConfig = configStore.save((savedConfig) => {
      const project = savedConfig.projects.find((candidate) => candidate.id === session.id);
      if (project?.name === checkedAutoName) project.name = sessionName;
    });
    if (freshConfig) applyConfigReload(freshConfig);
  }

  function applySettingsReload(newConfig: GlimmervoidConfig): void {
    configStore.applySettings(newConfig);
    telemetry.applyConfig();
    applyCustomAgents(newConfig);
    updateCheck.applySettings();
    notifications.applySettings();
    laneAssembly.restartServiceLanes();
    watcherLink.credentialsMayHaveChanged();
  }

  function downloadUpdateOnceListening() {
    if (httpServer.listening) return updateApply.applyUpdate();
    return new Promise<void>((resolve) => { httpServer.once('listening', resolve); }).then(() => updateApply.applyUpdate());
  }
  const updateCheck = createBackendUpdateCheck({
    config,
    currentVersion: packageJson.version,
    platform: process.platform,
    checkForUpdate: options.checkForUpdate || undefined,
    getUpdateJournal: () => updateApply.getJournal(),
    isRestartRequested: () => updateApply.isRestartRequested(),
    isSupervised: () => updateApply.isSupervised(),
    managedBy: normalizeManagedBy(process.env.GLIMMERVOID_MANAGED_BY),
    getBinaryUpdaterPath: () => updateApply.getBinaryUpdaterPath(),
    probeBinaryUpdater: () => updateApply.probeBinaryUpdater(),
    broadcastControl,
    logger: console,
    ...(options.downloadUpdatesInBackground ? { downloadUpdate: downloadUpdateOnceListening } : {}),
  });
  const installRecordPath = path.join(glimmervoidHomeDir(), 'update-install.json');
  const updateApply = createUpdateApplyLane({
    gitWorkspace: assembledGitWorkspace,
    runCommand: execFileAsync,
    fsPromises: fs.promises,
    packageRoot,
    journalPath: path.join(glimmervoidHomeDir(), 'update-journal.json'),
    getUpdateStatus: updateCheck.getStatus,
    installRecordPath,
    reportDownload: (report) => telemetry.capture('update_download_finished', report),
    getUpdateChannel: () => normalizeUpdateChannel(config.updateChannel),
    broadcastControl: (message) => {
      broadcastControl(message);
      updateCheck.refreshApplyAvailability();
    },
    logger: console,
  });
  let repositoriesTrackingPostTurnReports: RepositoryTrackingReports[] = [];
  let isRecheckingPostTurnReports = false;
  function postTurnLeftoversMessage() {
    return {
      type: 'post-turn-leftovers' as const,
      repositories: repositoriesTrackingPostTurnReports.map(({ repositoryPath }) => repositoryPath),
      command: trackedReportCleanupCommands(repositoriesTrackingPostTurnReports, process.platform),
    };
  }
  function startPostTurnLeftoverCleanup(): void {
    cleanPostTurnLeftovers({ projects: config.projects }).then((repositories) => {
      repositoriesTrackingPostTurnReports = repositories;
      if (repositories.length > 0) broadcastControlFromWebSockets(postTurnLeftoversMessage());
    }).catch((error) => {
      console.warn(`[post-turn] old report cleanup failed: ${errorMessage(error)}`);
    });
  }
  function recheckPostTurnLeftovers(): void {
    if (isRecheckingPostTurnReports || repositoriesTrackingPostTurnReports.length === 0) return;
    isRecheckingPostTurnReports = true;
    const previousRepositories = repositoriesTrackingPostTurnReports;
    recheckRepositoriesTrackingReports(previousRepositories).then((repositories) => {
      if (JSON.stringify(repositories) === JSON.stringify(previousRepositories)) return;
      repositoriesTrackingPostTurnReports = repositories;
      broadcastControlFromWebSockets(postTurnLeftoversMessage());
    }).catch((error) => {
      console.warn(`[post-turn] old report re-check failed: ${errorMessage(error)}`);
    }).finally(() => {
      isRecheckingPostTurnReports = false;
    });
  }
  const configuredDoormanUrl = config.remote?.doormanUrl ?? null;
  async function prepareLocalDoorman(): Promise<void> {
    if (configuredDoormanUrl !== null) return retireLocalDoorman(glimmervoidHomeDir(), port);
    const remoteListenerPort = trust.remoteListenerPort();
    if (remoteListenerPort === null) return;
    await ensureDoorman({ glimmervoidHome: glimmervoidHomeDir(), localPort: port, bindHost: bindDecision.host, remoteListenerPort, version: packageJson.version });
  }
  const announceHostReadyChanged = () => { broadcastControl?.({ type: 'host-ready-changed', timestamp: clock.nowMs() }); };
  const watcherLink = createWatcherLink({
    linkSecret: loadOrCreateLinkSecret(watcherLinkKeyPath(glimmervoidHomeDir()), legacyWatcherLinkKeyPath(glimmervoidHomeDir())),
    credentials: () => ({ github: laneAccessConfigOf(configStore.config, null).readToken, posthog: readPosthogReadConnection(configStore.config) }),
    telemetry,
    startWatcher: createRemoteWatcherStarter({
      resolveWatcherUrl: async () => configuredDoormanUrl ?? localDoormanUrl(glimmervoidHomeDir(), port),
      prepareWatcher: prepareLocalDoorman,
      whenDoormanStops: () => configuredDoormanUrl === null ? whenLocalDoormanStops(glimmervoidHomeDir(), port) : null,
    }),
    onGithubAppTokenChange: () => {
      laneAssembly.restartServiceLanes();
      announceHostReadyChanged();
    },
  });
  githubAppGrantsOfLink = { tokenFor: watcherLink.githubAppTokenFor, tokens: watcherLink.githubAppTokens, hasAny: watcherLink.hasGithubAppGrants };
  githubUserCredentialOfLink = watcherLink.githubUserCredential;
  const commitSigning = createCommitSigning({ store: hostSigningKeys, githubUserCredential: () => githubUserCredentialOfLink(), githubConnectionState: () => watcherLink.githubConnection('read'), onChanged: announceHostReadyChanged });
  const githubConnection = followingGithubConnection(watcherLink.githubConnection, commitSigning, announceHostReadyChanged);
  const hostReady = createHostReady({ githubConnection: () => githubConnection('read'), commitSigningStatus: () => commitSigning.act('read'), ghShimDir });
  const idleStop = startIdleStop({
    liveSessions: allLiveSessions,
    requestHostStop: watcherLink.requestHostStop,
    reportStopRequested: (properties) => telemetry.capture('idle_stop_requested', properties),
    onHostWoke: () => {
      watcherLink.hostWoke();
      githubConnectionAlerts.check();
      sessionRuntime.recheckSandboxLogins();
    },
    nextWakeAt: watcherLink.nextAlarmDueAt,
  });
  const githubConnectionAlerts = startGithubConnectionAlerts({
    githubConnection,
    noticeOfKeyGoneFromGithub: commitSigning.noticeOfKeyGoneFromGithub,
    notify: (name, category, message) => { notificationManager.trigger(name, category, message); },
    statePath: glimmervoidStatePath('github-connection-alerts.json'),
  });
  watcherLink.whenLinked(githubConnectionAlerts.check);
  const diskAlerts = startDiskAlerts({
    watchedPaths: () => [glimmervoidHomeDir(), ...configStore.config.projects.map((project) => configuredWorktreeRoot(configStore.config, project.path))],
    reserveBytes: () => diskReserveBytes(configStore.config),
    notify: (name, category, message) => { notificationManager.trigger(name, category, message); },
    reclaim: {
      worktreeRoots: () => configStore.config.projects.map((project) => configuredWorktreeRoot(configStore.config, project.path)),
      projectPaths: () => configStore.config.projects.map((project) => project.path),
      liveWorktreePaths: laneAssembly.liveWorktreePaths,
    },
    measureSessionTemp: measureSessionTempFolders,
  });
  let stopConfigWatch: (() => void) | null = null;
  let shouldReleaseHomeLockOnShutdown = true;
  const stopBackend = createBackendShutdown({
    configStore,
    bootWork,
    ownedPaths: laneAssembly.ownedPaths,
    cancelAutoResume: sessionRegistry.cancelAutoResume,
    cancelPostTurnLeftoverCleanup: () => httpServer.off('listening', startPostTurnLeftoverCleanup),
    healthInterval,
    getStopConfigWatch: () => stopConfigWatch,
    remoteAuth,
    stopUpdateCheck: updateCheck.stop,
    stopUpdateApply: updateApply.stop,
    notificationManager,
    telegramChannel,
    sessions,
    agentSessions,
    reviewSessions,
    investigationSessions,
    taskTitleSessions: laneAssembly.taskTitleSessions,
    directorSessions: laneAssembly.directorSessions,
    raceSessions: laneAssembly.raceSessions,
    branchGc,
    posthog,
    teamReview,
    myPrs,
    packStore,
    packSources: laneAssembly.packSources,
    packLaunchers: laneAssembly.packLaunchers,
    community,
    workflows: laneAssembly.workflows,
    races: laneAssembly.races,
    wargames: laneAssembly.wargames,
    starHint: laneAssembly.starHint,
    usage,
    verification: {
      stop: () => {
        verification.stop();
        heavyCommandGate.stop();
      },
    },
    traceWiring,
    uploadsWiring,
    whiteboards,
    traceChangeBroadcast,
    taskTitleRefiner: laneAssembly.taskTitleRefiner,
    director,
    telegramOutbox,
    heartbeat,
    outcomes,
    telemetry,
    watcherLink,
    idleStop,
    githubConnectionAlerts,
    diskAlerts,
    telegramInbound: notifications.telegramInbound,
    remoteListenerPortFile: { stop: withdrawRemoteListenerPort },
    controlWss,
    dataWss,
  });
  const shutdown = () => {
    httpServer.off('listening', updateHomeLockPortOnListen);
    const outcome = stopBackend();
    if (shouldReleaseHomeLockOnShutdown) homeLock.release();
    return outcome;
  };
  const lifecycleServers: Server[] = [agentIngressServer];
  const remoteListenerPortFile = remoteListenerPortPath(glimmervoidHomeDir(), port);
  const remoteListenerPortOwner = `${process.pid}-${crypto.randomUUID()}`;
  function publishRemoteListenerPort(boundPort: number): void {
    fs.mkdirSync(path.dirname(remoteListenerPortFile), { recursive: true });
    fs.writeFileSync(remoteListenerPortFile, `${boundPort}\n${remoteListenerPortOwner}\n`);
  }
  function withdrawRemoteListenerPort(): void {
    const publishedText = fs.existsSync(remoteListenerPortFile) ? fs.readFileSync(remoteListenerPortFile, 'utf8') : '';
    if (publishedText.split('\n')[1] === remoteListenerPortOwner) fs.rmSync(remoteListenerPortFile, { force: true });
  }
  watcherLink.registerProbeSource({
    ...laneAssembly.githubStore.probeSource,
    onWatcherProblem: (problem) => {
      for (const githubLane of [laneAssembly.myPrs, laneAssembly.teamReview, laneAssembly.workflows]) githubLane.setWatcherProblem(problem);
    },
  });
  laneAssembly.githubStore.onProbesMayHaveChanged(watcherLink.probesMayHaveChanged);
  if (agentApi) {
    watcherLink.registerAlarmSource(agentApi.sessionWakes);
    agentApi.sessionWakes.onAlarmsMayHaveChanged(watcherLink.probesMayHaveChanged);
    laneAssembly.onBudgetHoldReleased(agentApi.sessionWakes.noteBudgetHoldReleased);
  }
  watcherLink.registerAlarmSource(laneAssembly.packLaunchers);
  laneAssembly.packLaunchers.onAlarmsMayHaveChanged(watcherLink.probesMayHaveChanged);
  watcherLink.registerAlarmSource(laneAssembly.teamReview.alarmSource);
  laneAssembly.teamReview.alarmSource.onAlarmsMayHaveChanged(watcherLink.probesMayHaveChanged);
  watcherLink.registerProbeSource(laneAssembly.posthog.probeSource);
  laneAssembly.posthog.onProbesMayHaveChanged(watcherLink.probesMayHaveChanged);
  const { requestShutdown, requestRestart } = createLifecycle({
    shutdown: () => {
      shouldReleaseHomeLockOnShutdown = false;
      httpServer.off('listening', updateHomeLockPortOnListen);
      return stopBackend();
    },
    httpServer,
    extraServers: lifecycleServers,
    onRestart: options.onRestart ? () => { homeLock.release(); options.onRestart?.(); } : null,
    exit: (code) => {
      homeLock.release();
      return (options.exit ?? process.exit)(code);
    },
    spawn: (file, args, spawnOptions) => spawn(file, args, {
      ...spawnOptions,
      env: { ...(spawnOptions.env ?? process.env), [HANDOFF_FROM_PID_ENV]: String(process.pid) },
    }),
    beforeHandOff: updateApply.handOffStagedUpdate,
  });

  const seatSandboxedWargames: typeof laneAssembly.wargames = {
    ...laneAssembly.wargames,
    startMatch: async (...startArguments) => {
      const refusal = await sessionRuntime.seatSandboxRefusal();
      if (refusal !== null) return { ok: false, error: `Wargames seats cannot be sandboxed here: ${refusal}` };
      return laneAssembly.wargames.startMatch(...startArguments);
    },
  };

  ({ removeExitedSession, closeSession, raceLauncher, wargamesLauncher, branches: branchLauncher } = createBackendControl({
    onControlConnection,
    sessions,
    agentSessions,
    markChildWorktreeDiscard: (childId) => agentApi?.markChildWorktreeDiscard(childId),
    sessionWakes: {
      pendingWakesBySession: () => agentApi?.sessionWakes.pendingWakesBySession() ?? [],
      cancelForOperator: async (sessionId, wakeId) => agentApi ? agentApi.sessionWakes.cancelForOperator(sessionId, wakeId) : 'Wakes are not available yet',
      scheduleAtLimitReset: async (session, fireAt, text) => agentApi ? agentApi.sessionWakes.scheduleAtLimitReset(session, fireAt, text) : 'Wakes are not available yet',
    },
    githubAppGrants,
    githubUserCredential: () => githubUserCredentialOfLink(),
    config,
    configStore,
    broadcastControl,
    broadcastControlFlushed: webSockets.broadcastControlFlushed,
    flushCollection: (collection) => {
      if (collection === 'sessions' || collection === 'chat-outbox') flushPendingSessionStatus();
    },
    controlReplayLog,
    agentAccounts,
    remoteSetup,
    telegramDelivery: notifications.telegramDelivery,
    generateProjectId,
    makeSession,
    wireSessionEvents,
    applyConfigReload,
    applySettingsReload,
    requestShutdown,
    requestRestart,
    acknowledgeSeenAlert,
    setTerminalColors,
    buildHealthSnapshot,
    getUpdateStatus: updateCheck.getStatus,
    getUpdateJournal: updateApply.getJournal,
    getPostTurnLeftoversNotice: () => (repositoriesTrackingPostTurnReports.length > 0 ? postTurnLeftoversMessage() : null),
    recheckPostTurnLeftovers,
    checkNow: updateCheck.checkNow,
    applyUpdate: updateApply.applyUpdate,
    noteRestartRequested: () => {
      updateApply.noteRestartRequested();
      updateCheck.refreshApplyAvailability();
    },
    laneAssembly: { ...laneAssembly, wargames: seatSandboxedWargames },
    posthog,
    teamReview,
    community,
    myPrs,
    usage,
    readTracePage: traceWiring?.readTracePage ?? null,
    sessionDocs,
    sessionPreviews,
    sessionDisplays,
    secrets: secretsBroker,
    testSecretSource,
    githubConnection,
    commitSigning,
    hostReady,
    whiteboards,
    codemap,
    studioRepos,
    noteStudioShown,
    boardAsks,
    director,
    reviews,
    changeMaps,
    verification,
    sessionReview: laneAssembly.sessionReview,
    serverBuild: () => serverBuild,
    telemetry,
    logger: console,
  }));

  webSockets.attachDataConnection();
  const { handleUpgrade } = webSockets;
  httpServer.on('upgrade', handleUpgrade);
  updateApply.startAfterListening(httpServer);
  httpServer.once('listening', startPostTurnLeftoverCleanup);
  httpServer.once('listening', updateHomeLockPortOnListen);

  broadcastSettings = () => broadcastControl?.({ type: 'settings-updated', settings: buildSettingsPayload({ configStore, telegramDelivery: notifications.telegramDelivery.status() }) });
  const agentModelCatalog = startLiveSettingsSources({ onChange: () => broadcastSettings?.(), log: console });
  const stopFollowingTeamReviewEnvironment = onTeamReviewEnvironmentChanged(() => broadcastSettings?.());
  const stopConfigFileWatch = configStore.watchForChanges((newConfig) => {
    applyConfigReload(newConfig);
    broadcastSettings?.();
    broadcastControl?.(secretsBroker.approvalsMessage());
    secretsBroker.refreshCards();
  }, { reloadDebounceMs: options.configReloadDebounceMs });
  stopConfigWatch = () => {
    stopConfigFileWatch();
    agentModelCatalog.stop();
    stopFollowingTeamReviewEnvironment();
  };
  updateCheck.start();
  void removeRetiredCheckCache();
  sendInstallReport({
    filePath: installRecordPath,
    runningVersion: packageJson.version,
    deliver: (report, eventId) => telemetry.captureConfirmed('update_install_finished', report, eventId),
  }).catch((error: unknown) => console.warn(`[update] the install report was not sent: ${errorMessage(error)}`));

  return {
    shutdown,
    watcherLink,
    requestShutdown,
    requestRestart,
    handOffStagedUpdate: updateApply.handOffStagedUpdate,
    port,
    hookPort: getHookPort,
    app,
    telemetry,
    version: packageJson.version,
    getSession: getSessionAny,
    getLane: laneAssembly.current,
    whiteboards,
    bindHost: bindDecision.host,
    remote: {
      configuredPort: remote.port,
      publicHost: remote.publicHost,
      markBound(boundPort: number) {
        trust.markRemoteListenerBound(boundPort);
        publishRemoteListenerPort(boundPort);
      },
      attach(remoteHttpServer: Server) {
        remoteHttpServer.on('request', (request, response) => {
          if (request.url?.split('?')[0] === NUDGES_PATH) {
            watcherLink.answerNudgeRequest(request, response);
            return;
          }
          if (request.url?.split('?')[0] === DEVICE_PAIRING_PATH) {
            watcherLink.answerDevicePairingRequest(request, response, remoteAuth.devicePairingFor);
            return;
          }
          if (request.url?.split('?')[0] === OWNER_LINK_PATH) {
            watcherLink.answerOwnerLinkRequest(request, response, (workosUserId) => telemetry.linkOwner(workosUserId));
            return;
          }
          app(request, response);
        });
        remoteHttpServer.on('upgrade', handleUpgrade);
        lifecycleServers.push(remoteHttpServer);
      },
    },
  };
}

type Backend = ReturnType<typeof createBackend>;

async function startBackendLinks(backend: Backend): Promise<Server> {
  const remoteServer = http.createServer();
  backend.remote.attach(remoteServer);
  await new Promise<void>((resolve, reject) => {
    remoteServer.once('error', reject);
    remoteServer.listen(backend.remote.configuredPort ?? 0, backend.bindHost, () => {
      remoteServer.off('error', reject);
      resolve();
    });
  });
  const address = remoteServer.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : 0;
  backend.remote.markBound(boundPort);
  console.log(`Glimmervoid remote listener on http://${backend.bindHost}:${boundPort} (paired devices only)`);
  console.log(`  proxy target for ${backend.remote.publicHost || '(remote.publicHost not set)'}; pair a device with: glimmervoid pair`);
  backend.watcherLink.start().catch((error: unknown) => {
    console.warn(`[watcher] link failed to start, lanes keep their own timers: ${errorMessage(error)}`);
  });
  return remoteServer;
}

export {
  createBackend, startBackendLinks, runAutoResume, persistSessionField, decideWasActiveFlip, carryWorktreeAcrossRecreate,
  reconcileSessionWorktrees, shouldStartAfterModify,
};
