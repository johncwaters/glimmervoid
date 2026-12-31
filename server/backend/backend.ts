import { readPosthogReadConnection } from '../radar/core/radar-lane-core.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolveLocalPort } from '../core/remote-config.ts';
import { createMachineWiring } from '../machines/machine-wiring.ts';
import { createBackendWatchBridge } from '../watch/watch-bridge-wiring.ts';
import { createRemoteListenerPortFile } from './remote-listener-port-file.ts';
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
import { createSpeechEngine } from '../speech/speech-engine.ts';
import { createSpeechInstaller } from '../speech/speech-install.ts';
import { DEFAULT_WHISPER_MODEL } from '../../shared/contracts/speech.ts';
import { createHostUrlOpener } from '../host-url-opener.ts';
import { createAgentApiWiring } from '../agent-api-wiring.ts'; import { createPackWakeSourcePort } from '../wakes/wake-wiring.ts';
import { createFileClaims } from '../file-claims.ts';
import { STATES } from '../../shared/states.ts';
import { createWhiteboardWiring, WHITEBOARDS_FOLDER_NAME } from '../whiteboard/whiteboard-wiring.ts';
import { createReviewWiring, REVIEWS_FOLDER_NAME } from '../review/review-wiring.ts';
import type { ProvisionalBoardNaming } from '../whiteboard/whiteboard-wiring.ts';
import { createPageDrawer } from '../whiteboard/page-drawing.ts';
import { createRemoteSetupWiring } from '../remote-setup-wiring.ts';
import type { AgentApi } from '../agent-api-wiring.ts';
import { configFileViewOf, readSettingsForAgent } from '../core/settings-readout-core.ts';
import { readPacksForAgent } from '../packs/pack-agent.ts';
import { createPreviewUpgrades, probePreview } from '../preview-proxy.ts';
import { createBackendWebSockets } from './backend-websockets.ts';
import { attachTransferConnections } from './transfer-socket.ts';
import type { ControlBroadcast } from './backend-websockets.ts';
import { createBackendShutdown, type ShutdownOptions } from './backend-shutdown.ts';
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
import { startBackendIdleRestart } from '../idle-restart-wiring.ts';
import { startGithubConnectionAlerts } from '../github-connection-alerts.ts';
import { createGithubSource } from '../github/github-source.ts';
import { startDiskAlerts } from '../disk-headroom.ts';
import { measureSessionTempFolders } from '../session-temp/session-temp.ts';
import { diskReserveBytes } from '../core/disk-headroom-core.ts';
import { configuredWorktreeRoot } from '../core/integration-branch-core.ts';
import { createRemoteWatcherStarter } from '../../cloud/link/remote-watcher-starter.ts';
import { createCommitSigning, createUnsignedCommitNotices, followingGithubConnection } from '../commit-signing.ts';
import { createHostReady } from '../ready-host.ts';
import { ensureDoorman, localDoormanUrl, whenLocalDoormanStops } from '../../cloud/doorman/ensure-doorman.ts';
import { clock, setOperatorTimezoneSource } from '../../shared/clock.ts';
import { NUDGES_PATH } from '../../shared/contracts/watcher-link.ts';
import { loadOrCreateLinkSecret } from '../../cloud/link/link-secret.ts';
import { laneAccessConfigOf } from '../lanes/core/lane-permissions-core.ts';
import type { GithubUserGrant } from '../../shared/contracts/watcher-link.ts';
import type { AgentIngressDependencies } from './backend-http.ts';
import { decideWasActiveFlip, machineSkipsPermissionsByDefault, shouldStartAfterModify } from '../session/core/session-registry-core.ts';
import { createBackendHealth, resolveHeadroomReader } from './backend-health.ts';
import { createBackendNotifications } from './backend-notifications.ts';
import { createBackendControl } from './backend-control.ts'; import { createBackendDirector } from '../director/director-backend.ts'; import type { CloneJobs } from '../control-handlers.ts';
import { createBackendUpdateCheck } from './backend-update.ts';
import { normalizeUpdateChannel } from '../core/update-core.ts';
import { sendInstallReport } from '../install-report.ts';
import { detectInstallFlavor, removeRetiredCheckCache } from '../update-check.ts';
import type { CheckForUpdate } from './backend-update.ts';
import { createBackendSessionRuntime } from './backend-session-runtime.ts';
import { deleteLeftoverWorktreeTrash } from '../git/git-workspace.ts';
import { sweepReturnedWorktreeFolders } from '../leftover-sweeps.ts';
import { removalsJournalPath, trimRemovalJournalSync } from '../removal-journal.ts';
import { deleteRetiredGuardrailsFolders } from '../session-temp/retired-guardrails.ts';
import { createOutcomesLane } from '../outcomes-wiring.ts';
import { createUpdateApplyLane } from '../update-apply.ts';
import { cleanPostTurnLeftovers, recheckRepositoriesTrackingReports } from '../post-turn-leftovers.ts';
import { trackedReportCleanupCommands } from '../../shared/post-turn-leftovers.ts';
import type { RepositoryTrackingReports } from '../../shared/post-turn-leftovers.ts';
import { errorMessage } from '../../shared/text.ts';
import { assetRoot, bundled, examplePacksDir, packageRoot, refuseUnstableSelfLaunches, resolveFnoxPath } from '../runtime-paths.ts';
import { createTelemetry } from '../telemetry.ts';
import { createSessionDisplays } from '../session/session-displays.ts';
import { previewBasePath } from '../core/preview-proxy-core.ts';
import { createSessionDocsWiring } from '../session/session-docs-wiring.ts';
import { glimmervoidStatePath, prepareConfigFolder } from '../glimmervoid-state.ts';
import { COMMIT_SESSIONS_FOLDER_NAME, PROVENANCE_WRITER_FILE_NAME, createCommitSessions, createProvenanceWriterId } from '../commit-sessions.ts';
import { buildSettingsPayload, startLiveSettingsSources } from '../settings-payload.ts';
import { glimmervoidHomeDir as resolveGlimmervoidHomeDir, isOperatorHomeUnderTest } from '../core/config-path-core.ts';
import { buildSetupSnapshot, decideIsDevInstall, parsePosthogReleaseId } from '../core/telemetry-core.ts';
import { promptContextReplyOf } from '../../session/core/refocus-core.ts';
import { DISPLAY_EXPLAIN_LINE } from '../../mcp/core/instructions.ts';
import { lookupWhy } from '../why-lookup.ts';
import { createSecretsBroker } from '../secrets/secrets-broker.ts';
import { createSecretsWriter } from '../secrets/secrets-writer.ts';
import { createAgeStore } from '../secrets/age-store.ts';
import { createFnoxRunner } from '../secrets/fnox-runner.ts';
import { SecretSource, vaultManagerOf } from '../../shared/contracts/secrets.ts';
import type { SecretSourceTestResult } from '../../shared/contracts/secrets.ts';
import { wireSecretsBroker } from '../secrets/secrets-wiring.ts';
import { createVerificationWiring } from '../verification/verification-wiring.ts';
import { resolveHostResourceProfile } from '../core/memory-admission-core.ts';
import { readMemoryHeadroom } from '../memory-probe.ts';
import { createHeavyCommandGate } from '../spawn-gate.ts';
import { createLoopGuardWiring } from '../session/loop-guard-wiring.ts';
import { createReactionsWiring } from '../reactions-wiring.ts';
import { legacyVaultCompanionPath, legacyWatcherLinkKeyPath, vaultCompanionPath, watcherLinkKeyPath } from '../secrets/core/secret-files-core.ts';
import { HANDOFF_FROM_PID_ENV } from '../core/home-lock-core.ts';
import { withBootNodeOptions } from '../boot-node-options.ts';
import { createRemoteEgressGateway } from '../sandbox/remote-egress-gateway.ts';
import type { RemoteEgressUpstream } from '../sandbox/remote-egress-gateway.ts';
import { homeEgressBaseUrlOf } from '../sandbox/core/remote-egress-core.ts';
import { acquireHomeLockSync, claimBootHomeLock } from '../home-lock.ts';
import type { HomeLockHandle } from '../home-lock.ts';

interface CreateBackendOptions {
  staticDir?: string | null; settingsDefaults?: Record<string, unknown>; checkForUpdate?: CheckForUpdate | null; onRestart?: (() => void) | null; exit?: (code?: number) => unknown; downloadUpdatesInBackground?: boolean; localPort?: number; egressUpstream?: RemoteEgressUpstream;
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
  void scanAgentCommands();
  const port = options.localPort ?? resolveLocalPort({ envPort: process.env.GLIMMERVOID_PORT, configPort: config.port, defaultPort: DEFAULT_CONFIG.port });
  homeLock.updatePort(port);
  const boundDashboardAddress = (): AddressInfo | null => {
    const address = httpServer.address();
    return typeof address === 'string' ? null : address;
  };
  const boundDashboardPort = (): number => boundDashboardAddress()?.port ?? port;
  const updateHomeLockPortOnListen = (): void => { homeLock.updatePort(boundDashboardPort()); };

  const trust = createBackendTrust({
    localPort: port,
    remoteConfig: config.remote,
    env: process.env,
    onPairingsChanged: () => { broadcastSettings?.(); machines.closeUntrusted(); webSockets.closeUntrustedSockets(remoteAuth.isDeviceTrusted); remoteAuth.closeUntrustedRequests(); previewUpgrades.closeRefused(); },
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
  let cloneJobs: CloneJobs | null = null;
  let agentApi: AgentApi | null = null;
  let gitWorkspace: ReturnType<typeof createBackendLanes>['gitWorkspace'] | null = null;
  const sessionRuntime = createBackendSessionRuntime({
    config, configStore,
    getGitWorkspace: () => gitWorkspace,
    getSecretsBroker: () => sessionSecrets,
    githubUserToken: async () => (await githubUserCredentialOfLink())?.token ?? null,
    packMcpServersFor: (agentId, cwd) => laneAssembly.packStore.mcpServersForSession(agentId, cwd),
    sharedPackMcpServersFor: (agentId) => laneAssembly.packStore.sharedMcpServers(agentId), waitForClone: (source, signal) => (cloneJobs ? cloneJobs.waitFor(source, signal) : Promise.resolve({ ok: false, error: 'Repository cloning is unavailable on this host.' })),
    getBroadcastControl: () => broadcastControl, dashboardServer: httpServer,
    recordOutcome,
    logger: console,
    ownsHome: homeLock.mode !== 'shared',
    liveSessionNamesUsing: (accountId) => laneAssembly.allLiveSessions()
      .filter((session) => session.accountIdInUse === accountId || configStore.config.projects.some((project) => project.id === session.id && project.accountId === accountId))
      .map((session) => session.name),
    onConfigSaved: (freshConfig) => applyConfigReload(freshConfig),
  });
  const { agentAccounts, agentIngressServer, modelLogins, sharedEgressAuthority, getHookPort, ghShimDir, hookRouter, hostSigningKeys, makeSession, packSessionFiles, setTerminalColors, sshSigner, terminalKeeper } = sessionRuntime;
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
      const keepsHint = (command: HintedCommand) => (agentApi?.refuseRole(session, command) ?? null) === null;
      const promptMessages = [...session.takePromptNotes(keepsHint), whiteboards.takeBoardNotice(glimmervoidId), opensTurn && (agentApi?.refuseRole(session, 'display') ?? null) === null ? DISPLAY_EXPLAIN_LINE : null];
      const deliverable = promptMessages.filter((promptMessage) => promptMessage !== null);
      return deliverable.length === 0 ? null : promptContextReplyOf(replyShape, deliverable.join('\n\n'));
    },
    getAgentApi: () => agentApi,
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
  const dictationModel = () => configStore.config.dictationWhisperModel ?? DEFAULT_WHISPER_MODEL;
  const speechInstaller = createSpeechInstaller({ speechDir: glimmervoidStatePath('speech') });
  const speechEngine = createSpeechEngine({ installer: speechInstaller, readModel: dictationModel });
  const remoteEgress = createRemoteEgressGateway({ modelLogins, isRemoteRequest: (request) => request.socket.localPort === remoteListenerPort(), isDeviceTrusted: remoteAuth.isDeviceTrusted, isOwner: remoteAuth.isOwner, upstream: options.egressUpstream, logger: console });
  const machines = createMachineWiring({ configStore, build: serverBuild, version: packageJson.version, remoteListenerPort, remoteAuth, listSessions: () => [...sessions.values(), ...agentSessions.values()], homeChildren: () => agentApi?.homeChildren ?? null, pendingWakesBySession: () => agentApi?.sessionWakes.pendingWakesBySession() ?? [], broadcast: (frame) => broadcastControl?.(frame), notifications: () => notificationManager, update: () => ({ checkNow: updateCheck.checkNow, applyUpdate: updateApply.applyUpdate, installStagedBinaries: updateApply.installStagedBinaries, standaloneExecutablePath: updateApply.standaloneExecutablePath, isStandaloneBinaryInstall: updateApply.isStandaloneBinaryInstall, isAutoSelfUpdateAllowed: () => config.checkForUpdates !== false && updateApply.isStandaloneBinaryInstall(), whenIdle: updateApply.whenIdle, getUpdateStatus: updateCheck.getStatus, getUpdateJournal: updateApply.getJournal, requestKeeperSafeRestart: idleRestart.requestImmediateRestart }), remoteEgress, sharedEgressAuthority, modelLogins });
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
    machines,
    startCliSession: (input) => laneAssembly.packLaunchers.startCliSession({
      ...input,
      skipsPermissionsByDefault: machineSkipsPermissionsByDefault(configStore.config),
    }),
    isLinkPreviewEnabled: () => config.linkPreviews !== false,
    fetchLinkPreview: createLinkPreviewFetcher(),
    speech: { transcribe: speechEngine.transcribe, readStatus: () => speechInstaller.readStatus(dictationModel()), startInstall: () => speechInstaller.startInstall(dictationModel()) },
    getPackFile: (packName, fingerprint, filePath) => laneAssembly.packStore.servableFile(packName, fingerprint, filePath) ?? laneAssembly.packSources.servablePreview(fingerprint, filePath),
    packPreviews: boardPackPreviews,
    isPreviewShown: (sessionId, port) => sessionDisplays.isPortShown(sessionId, port),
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

  const previewUpgrades = createPreviewUpgrades({ secret: frameSecret, isPreviewShown: (sessionId, port) => sessionDisplays.isPortShown(sessionId, port), glimmervoidPortsFor: (request) => listenerPortsFor(request.socket), viewerAuth: { remoteListenerPort, devices: remoteAuth }, machineFrames: machines.frames, logger: console });
  const webSockets = createBackendWebSockets({
    remote,
    remoteAuth,
    remoteListenerPort,
    allowedHosts,
    listenerPortsFor,
    tokenMatches,
    hasOtherUpgradeListener: httpServer.listenerCount('upgrade') > 0,
    tryPreviewUpgrade: previewUpgrades.tryUpgrade,
    acceptMachineUpgrade: machines.acceptUpgrade,
    getSession: getSessionAny,
    recordOutcome,
    logger: console,
  });
  const {
    controlWss,
    onControlConnection,
    dataWss,
    transferWss,
    controlReplayLog,
    sessionDataClients,
    sessionViewerStates,
    lastTerminalViewerLeftAtMs,
    broadcastControl: broadcastControlFromWebSockets,
    closeSessionDataClients,
    viewerControlClientCount,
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
    machines.noteSessionMessage(message);
    if (message.type !== 'session-removed' || typeof message.id !== 'string') return;
    void whiteboards.forgetSession(message.id);
    void reviews.forgetSession(message.id);
    verification.forgetSession(message.id);
    heavyCommandGate.releaseSession(message.id);
    laneAssembly.sessionReview.forgetSession(message.id);
    sessionDisplays.forget(message.id);
    forgetSessionInSavedOrder(message.id);
  };
  const sessionDocs = createSessionDocsWiring({ broadcastControl: broadcastControlFromWebSockets });
  const dashboardOrigin = () => webSockets.dashboardOrigin() ?? `http://localhost:${boundDashboardPort()}`;
  const sessionDisplays = createSessionDisplays({ broadcastControl: broadcastControlFromWebSockets, isSessionLive: (sessionId) => getSessionAny(sessionId) !== null, findSession: getSessionAny, glimmervoidPorts: () => [boundDashboardPort(), remoteListenerPort(), getHookPort(), terminalKeeper.doorPort()].filter((portNumber): portNumber is number => typeof portNumber === 'number' && portNumber > 0), ingestFile: (sourcePath, sessionId) => whiteboards.assets.ingestFile(sourcePath, sessionId), memberPathsOf: (assetId) => whiteboards.assets.memberPathsOf(assetId), onShownPortsChanged: previewUpgrades.closeRefused, logger: console, previewBasePathOf: (sessionId, port) => previewBasePath(frameSecret, { sessionId, port }), probePreview, dashboardOrigin, keptViewsFolder: glimmervoidStatePath('displays') });
  const whiteboards = createWhiteboardWiring({
    boardsRoot: glimmervoidStatePath(WHITEBOARDS_FOLDER_NAME),
    displayAssetIds: () => sessionDisplays.assetIds(),
    broadcastControl: broadcastControlFromWebSockets,
    reportBoardOpened: (report) => telemetry.capture('board_opened', report),
    codeContextOf: (sessionId) => {
      const session = getSessionAny(sessionId);
      return session ? { root: session.effectiveCwd(), readChangeScopes: () => session.getChangeScopes() } : null;
    },
    projectOf: (sessionId) => getSessionAny(sessionId)?.path ?? null,
    parentIdOf: (sessionId) => getSessionAny(sessionId)?.parent?.sessionId ?? null,
    onBoardNamedProvisionally: (naming) => nameProvisionalBoard(naming),
    dashboardOrigin,
    drawPage: createPageDrawer({ servePageFile: (request, response, assetId, memberPath) => serveBoardPageFile(request, response, whiteboards.assets, assetId, memberPath) }),
  });
  const reviews = createReviewWiring({
    reviewsRoot: glimmervoidStatePath(REVIEWS_FOLDER_NAME),
    broadcastControl: broadcastControlFromWebSockets,
    findSession: (sessionId) => getSessionAny(sessionId),
  });

  const sessions = new Map<string, Session>();
  const agentSessions = new Map<string, Session>();
  const fileClaims = createFileClaims({ findLiveSession: (sessionId) => allLiveSessions().find((session) => session.id === sessionId && session.state !== STATES.DONE && session.state !== STATES.FAILED) ?? null });
  const verification = createVerificationWiring({
    getVerificationConfig: () => configStore.config.verification,
    builtInChecks: { outcomesOf: async (session) => whiteboards.layoutChecksOf(session.id), requiredIdsOf: async () => [], freshnessOf: (session) => whiteboards.layoutFreshnessOf(session.id) },
    isSessionSandboxOn: () => configStore.config.sessionSandbox === true,
    broadcastControl: broadcastControlFromWebSockets,
    heavyCommandGate,
    shownRunsPath: glimmervoidStatePath('shown-check-runs.json'),
    testConcurrency: hostResourceProfile.testConcurrency,
    logger: console,
  });
  const loopGuard = createLoopGuardWiring({ getLoopGuardConfig: () => configStore.config.loopGuard, logger: console });
  const reactions = createReactionsWiring({ readReactions: () => configStore.config.reactions, logger: console });
  const backendHealth = createBackendHealth({
    sessions,
    sessionDataClients,
    sessionViewerStates,
    lastTerminalViewerLeftAtMs,
    idleHibernation: { headroomFloorBytes: hostResourceProfile.headroomFloorBytes, readHeadroom: () => resolveHeadroomReader(readMemoryHeadroom)() },
    hangWatchdog: { storeFilePath: path.join(glimmervoidHomeDir(), homeLock.mode === 'shared' ? `hang-watchdog-${port}.json` : 'hang-watchdog.json'), packageRoot, telemetry },
    logger: console,
  });

  const notifications = createBackendNotifications({
    config,
    sessions, linkedMachines: machines,
    controlWss,
    onControlConnection,
    dataWss,
    transferWss,
    broadcastControl,
    recordOutcome,
    isDeviceTrusted: remoteAuth.isDeviceTrusted,
    onPushFailureChanged: () => broadcastSettings?.(),
    logger: console,
  });
  const {
    acknowledgeSeenAlert,
    heartbeat,
    investigationSessions,
    notificationManager,
    reviewSessions,
    phoneAlerts,
    webPush,
  } = notifications;

  function getSessionAny(id: string): Session | null {
    return sessions.get(id) || agentSessions.get(id) || null;
  }

  const provenanceWriterId = createProvenanceWriterId(glimmervoidStatePath(PROVENANCE_WRITER_FILE_NAME), console);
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
    githubUserCredential: () => githubUserCredentialOfLink(),
    githubSource,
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
    notificationManager,
    telemetry,
    logger: console,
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
    myPrs,
    packStore,
    traceChangeBroadcast, traceWiring,
    uploadsWiring, usage,
  } = laneAssembly;
  traceWiring?.on('trace-appended', ({ id }: { id: string }) => loopGuard.noteActivity(id));
  gitWorkspace = assembledGitWorkspace;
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
    telemetry,
    writeSecrets: createSecretsWriter(configStore),
  });
  const sessionSecrets = machines.shareVault({ broker: secretsBroker, ownAgeFile: { ...ageStore, read: (name) => fnoxRunner.read({ manager: 'age' }, name) } });
  wireSecretsBroker({ broker: secretsBroker, findSession: getSessionAny, broadcastControl: broadcastControlFromWebSockets });
  agentApi = createAgentApiWiring({
    config,
    agentSessions, findSessionById: getSessionAny, wakeSources: createPackWakeSourcePort(laneAssembly.packStore, laneAssembly.packJobs),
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
      myPrsStatus: () => myPrs.getStatus(), readAccounts: () => ({ accounts: agentAccounts.list(), planLimits: usage.getAccountPlanLimitsMessages() }),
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
    repoClones: assembledGitWorkspace, sessionWorktrees: assembledGitWorkspace, spawnGitWorkspace: assembledGitWorkspace,
    machines: machines.childMachines, remoteEgress, egressBaseUrl: () => homeEgressBaseUrlOf(remote, remoteListenerPort()), sharedEgressAuthority,
    linkedHomes: { send: machines.sendToHome, isTrusted: machines.isTrustedHomeDevice },
    secrets: sessionSecrets,
    wakesFilePath: glimmervoidStatePath('wakes.json'), memoryFilePath: glimmervoidStatePath('memory.json'), peerInboxFiles: { folderPath: glimmervoidStatePath('peer-messages'), configPath: configStore.configPath }, placementRecord: { filePath: glimmervoidStatePath('placed-children.json'), configPath: configStore.configPath }, spawnedChildRecord: { folderPath: glimmervoidStatePath('spawned-children'), configPath: configStore.configPath }, tracesDirectory: glimmervoidStatePath('traces'),
    fileClaims,
    sessionDisplays,
    verification,
    logger: console,
  });
  const remoteSetup = createRemoteSetupWiring({
    main: { version: packageJson.version, port },
    linkedMachineOf: machines.entryOf,
    config, agentSessions, makeSession,
    wireSessionEvents: (session: Session) => wireSessionEvents(session),
    closeSessionDataClients,
    broadcastControl,
    spawnGate,
    recordLane,
    setupRootDir: path.join(glimmervoidHomeDir(), 'remote-setup'),
    skillSourceDir: path.join(assetRoot, 'session', 'remote-setup'),
  });

  let flushPendingSessionStatus: () => void = () => {};
  const director = createBackendDirector({ config, configStore, sessions, agentSessions, directorSessions: laneAssembly.taskTitleSessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane, readPlanLimits: () => usage.getAccountPlanLimitsMessages(), traceWiring, broadcastControl, logger: console });
  const wireSessionStatusEvents = createSessionEventWiring({
    configStore, spawnedChildren: agentApi.spawnedChildren, config, recordLane, usage, broadcastControl, phoneAlerts, notificationManager, attachSessionPrLink, traceWiring, verification, loopGuard, director, reactions,
    commitSessions: createCommitSessions({
      storeRoot: glimmervoidStatePath(COMMIT_SESSIONS_FOLDER_NAME),
      logger: console,
      writerIdFn: provenanceWriterId,
      unsignedCommitNotices: createUnsignedCommitNotices({ store: hostSigningKeys, notify: (name, category, message) => { notificationManager.trigger(name, category, message); } }),
    }),
    pushProvenanceNotes: (repoDir: string) => assembledGitWorkspace.pushProvenanceNotes(repoDir),
    taskTitleRefiner: laneAssembly.taskTitleRefiner,
    starHint: laneAssembly.starHint,
    closeSessionDataClients,
    removeExitedSession: (id: string) => removeExitedSession?.(id),
    telemetry,
    registerStatusFlusher: (flush) => { flushPendingSessionStatus = flush; },
    logger: console,
  });

  function wireSessionEvents(session: Session): void {
    wireSessionStatusEvents(session);
    session.on('exit', () => heavyCommandGate.releaseSession(session.id));
    session.on('teardown', () => heavyCommandGate.releaseSession(session.id));
    agentApi?.watchSessionWakes(session);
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
    ensureProjectIds, restoreSpawnedChildren: agentApi.spawnedChildren.restore, relinkWaitingChildren: agentApi.spawnedChildren.relinkWaiting, takeOverRunningAgents: terminalKeeper.takeOverRunning,
    resolveAgentId: (agent: string | null | undefined) => {
      const adapter = resolveAdapter(agent);
      if (!adapter) throw new Error('Default agent adapter is unavailable');
      return adapter.id;
    },
    agentFingerprintOf: (agentId: string) => customAgentFingerprint(agentId),
    logger: console,
  });
  sessionRegistry.initialize();
  agentApi.placedChildren.adoptStoredPlacements();
  const reconcileProjectsOnReload = sessionRegistry.applyConfigReload;

  const waitingSessionIds = new Set(agentApi.spawnedChildren.unrestoredIds());
  const isSessionClosed = (sessionId: string) => getSessionAny(sessionId) === null && !waitingSessionIds.has(sessionId);
  verification.forgetClosedSessions(isSessionClosed);
  const bootWork: Promise<unknown>[] = [
    ...[sessionDisplays, whiteboards].map((owner) => owner.forgetClosedSessions(isSessionClosed)),
    whiteboards.fileUnfiledBoards(),
    whiteboards.followLinkedFolders(),
    deleteRetiredGuardrailsFolders(glimmervoidHomeDir()),
    deleteLeftoverWorktreeTrash(config.projects.map((project) => configuredWorktreeRoot(config, project.path)), console),
    reconcileOwnedPaths({
      ledger: laneAssembly.ownedPaths,
      configuredSessionIds: new Set([...sessions.keys(), ...agentSessions.keys(), ...waitingSessionIds]),
      git: laneAssembly.gitWorkspace,
      shareList: config.worktree?.share ?? DEFAULT_CONFIG.worktree.share,
      projectPaths: config.projects.map((project) => project.path),
    }).then(() => sweepReturnedWorktreeFolders({
      worktreeRoots: config.projects.map((project) => configuredWorktreeRoot(config, project.path)),
      journalPath: removalsJournalPath(glimmervoidHomeDir()),
      ledger: laneAssembly.ownedPaths,
    })),
  ];
  laneAssembly.packStore.on('changed', () => {
    registerPackAgents();
    sessionRegistry.recreateSessionsWithChangedAgents();
    void scanAgentCommands();
  });
  laneAssembly.startRuntimeLanes();

  function registerPackAgents(): void {
    for (const shadowedId of setCustomAgents(laneAssembly.packStore.agentClisInUse())) {
      console.warn(`[glimmervoid] the pack agent "${shadowedId}" is ignored: a built-in agent already has that id`);
    }
  }

  function applyConfigReload(newConfig: GlimmervoidConfig): void {
    reconcileProjectsOnReload(newConfig);
    machines.applyConfig(newConfig);
    void laneAssembly.packLaunchers.refresh();
  }

  function nameProvisionalBoard({ boardId, provisionalTitle, sessionId, cardTitle, caption }: ProvisionalBoardNaming): void {
    const session = getSessionAny(sessionId);
    void laneAssembly.taskTitleRefiner.nameBoard({
      boardId, provisionalTitle, sessionId, cardTitle, caption, sessionName: session?.name ?? null,
    });
  }

  function applySettingsReload(newConfig: GlimmervoidConfig): void {
    configStore.applySettings(newConfig); telemetry.applyConfig(); updateCheck.applySettings();
    notifications.applySettings(); laneAssembly.restartServiceLanes(); director.notifyConfigChanged(); watcherLink.credentialsMayHaveChanged();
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
  async function prepareLocalDoorman(): Promise<void> {
    const remoteListenerPort = trust.remoteListenerPort();
    if (remoteListenerPort === null) return;
    await ensureDoorman({ glimmervoidHome: glimmervoidHomeDir(), localPort: port, bindHost: bindDecision.host, remoteListenerPort, version: packageJson.version });
  }
  const announceHostReadyChanged = () => { broadcastControl?.({ type: 'host-ready-changed', timestamp: clock.nowMs() }); };
  const watcherLink = createWatcherLink({
    linkSecret: loadOrCreateLinkSecret(watcherLinkKeyPath(glimmervoidHomeDir()), legacyWatcherLinkKeyPath(glimmervoidHomeDir())),
    credentials: () => ({ github: laneAccessConfigOf(configStore.config).readToken, posthog: readPosthogReadConnection(configStore.config) }),
    telemetry,
    startWatcher: createRemoteWatcherStarter({
      resolveWatcherUrl: async () => localDoormanUrl(glimmervoidHomeDir(), port),
      prepareWatcher: prepareLocalDoorman,
      whenDoormanStops: () => whenLocalDoormanStops(glimmervoidHomeDir(), port),
    }),
    onGithubConnectionChange: announceHostReadyChanged,
  });
  githubUserCredentialOfLink = watcherLink.githubUserCredential;
  const commitSigning = createCommitSigning({ store: hostSigningKeys, githubUserCredential: () => githubUserCredentialOfLink(), githubConnectionState: () => watcherLink.githubConnection('read'), onChanged: announceHostReadyChanged });
  const githubConnection = followingGithubConnection(watcherLink.githubConnection, commitSigning, announceHostReadyChanged);
  const hostReady = createHostReady({ githubConnection: () => githubConnection('read'), commitSigningStatus: () => commitSigning.act('read'), ghShimDir });
  const idleRestart = startBackendIdleRestart({
    allLiveSessions,
    keptSessions: () => [...sessions.values(), ...agentSessions.values()],
    openDashboardCount: viewerControlClientCount,
    hasTerminalKeeper: () => terminalKeeper.doorPort() !== null,
    isIdleRestartAllowed: () => config.checkForUpdates !== false && updateCheck.getStatus()?.flavor === 'binary',
    getUpdateJournal: updateApply.getJournal,
    noteRestartRequested: () => { updateApply.noteRestartRequested(); updateCheck.refreshApplyAvailability(); },
    broadcastControlFlushed: webSockets.broadcastControlFlushed,
    requestRestart: () => requestRestart(),
    onHostWoke: () => { watcherLink.hostWoke(); githubConnectionAlerts.check(); sessionRuntime.recheckSandboxLogins(); },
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
  const remoteListenerPortFile = createRemoteListenerPortFile(port);
  const watchBridge = createBackendWatchBridge({ readConfig: () => configStore.config.watchBridge, occupiedPorts: () => [boundDashboardPort(), remoteListenerPort(), remote.port, getHookPort()], sessions, machines, transcribe: speechEngine.transcribe, logger: console });
  const stopBackend = createBackendShutdown({
    terminalKeeper, sessionsKeptThroughRestart: () => [...sessions.values(), ...agentSessions.values()], configStore, savedPlacementsSettled: agentApi.placedChildren.savedPlacementsSettled, savedSpawnedChildrenSettled: agentApi.spawnedChildren.settle,
    bootWork, ownedPaths: laneAssembly.ownedPaths, cancelAutoResume: sessionRegistry.cancelAutoResume,
    cancelPostTurnLeftoverCleanup: () => httpServer.off('listening', startPostTurnLeftoverCleanup),
    health: backendHealth, getStopConfigWatch: () => stopConfigWatch, remoteAuth,
    stopUpdateCheck: updateCheck.stop, stopUpdateApply: updateApply.stop,
    notificationManager, phoneAlerts, sessions, agentSessions, reviewSessions, investigationSessions,
    taskTitleSessions: laneAssembly.taskTitleSessions, branchGc, posthog, myPrs, packStore,
    packSources: laneAssembly.packSources, packLaunchers: laneAssembly.packLaunchers,
    packEngines: laneAssembly.packEngines, workflows: laneAssembly.workflows, starHint: laneAssembly.starHint,
    speechEngine, usage, watchBridge,
    verification: { stop: () => Promise.all([verification.stop(), heavyCommandGate.stop(), director.stop(), loopGuard.stop()]) },
    traceWiring, uploadsWiring, sessionDisplays, previewUpgrades, machines, whiteboards, traceChangeBroadcast,
    taskTitleRefiner: laneAssembly.taskTitleRefiner, heartbeat, outcomes, telemetry, watcherLink, idleRestart,
    githubConnectionAlerts, diskAlerts, telegramInbound: notifications.telegramInbound, remoteListenerPortFile,
    controlWss, dataWss, transferWss,
  });
  const shutdown = (shutdownOptions?: ShutdownOptions) => {
    httpServer.off('listening', updateHomeLockPortOnListen);
    const outcome = stopBackend(shutdownOptions);
    if (shouldReleaseHomeLockOnShutdown) homeLock.release();
    return outcome;
  };
  const lifecycleServers: Server[] = [agentIngressServer];
  watcherLink.registerProbeSource({
    ...laneAssembly.githubStore.probeSource,
    onWatcherProblem: (problem) => {
      for (const githubLane of [laneAssembly.myPrs, laneAssembly.workflows]) githubLane.setWatcherProblem(problem);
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
  watcherLink.registerProbeSource(laneAssembly.posthog.probeSource);
  laneAssembly.posthog.onProbesMayHaveChanged(watcherLink.probesMayHaveChanged);
  const { requestShutdown, requestRestart } = createLifecycle({
    shutdown: async (shutdownOptions) => {
      shouldReleaseHomeLockOnShutdown = false;
      if (shutdownOptions.keepsAgents) await terminalKeeper.holdAgents();
      return shutdown(shutdownOptions);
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
      env: { ...withBootNodeOptions(spawnOptions.env ?? process.env), [HANDOFF_FROM_PID_ENV]: String(process.pid) },
    }),
    beforeHandOff: updateApply.handOffStagedUpdate,
  });

  ({ removeExitedSession, cloneJobs } = createBackendControl({
    onControlConnection,
    sessions,
    agentSessions,
    markChildWorktreeDiscard: (childId) => agentApi?.markChildWorktreeDiscard(childId),
    sessionWakes: {
      pendingWakesBySession: () => agentApi?.sessionWakes.pendingWakesBySession() ?? [],
      cancelForOperator: async (sessionId, wakeId) => agentApi ? agentApi.sessionWakes.cancelForOperator(sessionId, wakeId) : 'Wakes are not available yet',
      scheduleAtLimitReset: async (session, fireAt, text) => agentApi ? agentApi.sessionWakes.scheduleAtLimitReset(session, fireAt, text) : 'Wakes are not available yet',
    },
    githubUserCredential: () => githubUserCredentialOfLink(),
    config,
    configStore,
    broadcastControl,
    broadcastControlFlushed: webSockets.broadcastControlFlushed,
    flushCollection: (collection) => {
      if (collection === 'sessions') flushPendingSessionStatus();
    },
    controlReplayLog,
    agentAccounts,
    remoteSetup,
    mintPhonePairingLink: remoteAuth.mintPhonePairingLink,
    telegramDelivery: notifications.telegramDelivery,
    webPush,
    phoneAlerts,
    generateProjectId,
    makeSession,
    wireSessionEvents,
    applyConfigReload,
    applySettingsReload,
    requestShutdown,
    requestRestart,
    acknowledgeSeenAlert,
    setTerminalColors,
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
    laneAssembly,
    posthog,
    myPrs,
    usage,
    readTracePage: traceWiring?.readTracePage ?? null,
    sessionDocs,
    sessionDisplays,
    secrets: { ...secretsBroker, isAsking: sessionSecrets.isAsking },
    testSecretSource,
    githubConnection,
    commitSigning,
    hostReady,
    machines,
    whiteboards,
    reviews,
    verification,
    sessionReview: laneAssembly.sessionReview, director,
    serverBuild: () => serverBuild,
    telemetry,
    logger: console,
  }));

  webSockets.attachDataConnection();
  attachTransferConnections({ transferWss, dashboardAddress: boundDashboardAddress, logger: console });
  httpServer.on('upgrade', webSockets.handleUpgrade);
  updateApply.startAfterListening(httpServer);
  httpServer.once('listening', startPostTurnLeftoverCleanup);
  httpServer.once('listening', updateHomeLockPortOnListen);

  broadcastSettings = () => broadcastControl?.({ type: 'settings-updated', settings: buildSettingsPayload({ configStore, telegramDelivery: notifications.telegramDelivery.status(), pushFailure: notifications.webPush.lastFailure() }) });
  const agentModelCatalog = startLiveSettingsSources({ onChange: () => broadcastSettings?.(), log: console });
  const stopConfigFileWatch = configStore.watchForChanges((newConfig) => {
    applyConfigReload(newConfig);
    broadcastSettings?.();
    broadcastControl?.(secretsBroker.approvalsMessage());
    secretsBroker.refreshCards();
  });
  stopConfigWatch = () => {
    stopConfigFileWatch();
    agentModelCatalog.stop();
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
    watchBridge,
    requestShutdown, requestRestart, requestKeeperSafeRestart: idleRestart.requestImmediateRestart,
    holdAgents: terminalKeeper.holdAgents,
    handOffStagedUpdate: updateApply.handOffStagedUpdate,
    port,
    hookPort: getHookPort,
    app,
    telemetry,
    version: packageJson.version,
    getSession: getSessionAny,
    getLane: laneAssembly.current,
    whiteboards, dialHome: machines.dialHome,
    bindHost: bindDecision.host,
    remote: {
      configuredPort: remote.port,
      publicHost: remote.publicHost,
      markBound(boundPort: number) {
        trust.markRemoteListenerBound(boundPort);
        remoteListenerPortFile.publish(boundPort);
      },
      attach(remoteHttpServer: Server) {
        remoteHttpServer.on('request', (request, response) => {
          if (request.url?.split('?')[0] === NUDGES_PATH) {
            watcherLink.answerNudgeRequest(request, response);
            return;
          }
          app(request, response);
        });
        remoteHttpServer.on('upgrade', webSockets.handleUpgrade);
        lifecycleServers.push(remoteHttpServer);
      },
    },
  };
}

type Backend = ReturnType<typeof createBackend>;

async function startBackendLinks(backend: Backend): Promise<Server> {
  const remoteServer = http.createServer({ requestTimeout: 0, headersTimeout: 60_000 });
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
  await backend.watchBridge.start().catch((error: unknown) => {
    console.warn(`[watch-bridge] failed to start: ${errorMessage(error)}`);
  });
  return remoteServer;
}

export {
  createBackend, startBackendLinks, runAutoResume, persistSessionField, decideWasActiveFlip, carryWorktreeAcrossRecreate,
  reconcileSessionWorktrees, shouldStartAfterModify,
};
