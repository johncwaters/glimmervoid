import path from 'node:path';
import { parseJsonOrNull } from '../core/json-core.ts';
import { sessionLinkedToPr } from '../github/core/team-review-core.ts';
import type { HookRouter } from '../../detection/hook-source.ts';
import type { Session } from '../../session/sessions.ts';
import type { ControlBroadcast, ControlConnectionHandler } from './backend-websockets.ts';
import { comparableDirectoryPath } from '../../shared/canonical-paths.ts';
import { sanitizeWorktreeName } from '../../shared/paths.ts';
import { comparablePrKey } from '../../shared/contracts/github-prs.ts';
import { deleteRetiredBenchmarkRuns, deleteRetiredIssuesCache, deleteRetiredPlans, deleteRetiredRemoteSessionData, deleteRetiredWargamesSeats } from './retired-feature-data.ts';
import { createRaceWiring } from '../race/race-wiring.ts';
import { contestantDiff, contestantDiffStats } from '../race/race-diff.ts';
import { REMOVED_CONTESTANT } from '../../shared/race-core.ts';
import { selectionArgs } from '../../shared/agent-models-core.ts';
import { absolutePathReadRule } from '../github/core/team-review-core.ts';
import { createRaceStore } from '../race/race-store.ts';
import { createReviewCaseLibrary } from '../race/review-cases.ts';
import { checkOutcomeOf, raceIdsOf } from '../race/core/race-core.ts';
import { runCommandSafely } from '../child-process-safe.ts';
import { buildAllowlistedChildEnv } from '../git/core/git-invocation-core.ts';
import { configuredIntegrationBranch } from '../core/integration-branch-core.ts';
import { KILLABLE_STATES } from '../../shared/states.ts';
import { createBranchGcWiring } from '../branch-gc-wiring.ts';
import { ABORT_CONFIG_SAVE, glimmervoidHomeDir } from '../config-store.ts';
import { PrFlowsSettings, prActionReportPath } from '../../shared/contracts/pr-flows.ts';
import type { ConfigStore, GlimmervoidConfig } from '../config-store.ts';
import { glimmervoidStatePath } from '../glimmervoid-state.ts';
import { laneAccountHomeFor } from '../../session/core/agent-account-core.ts';
import fs from 'node:fs';
import { createGitWorkspace, createGitWorkspaceSync } from '../git/git-workspace.ts';
import { createOwnedPathsLedger } from '../owned-paths-ledger.ts';
import { TASK_TITLE_LANE_TOOLS, createTaskTitleRefiner } from '../task-title-refiner.ts';
import { createLaneSpawn } from '../lanes/lane-spawn.ts';
import { createSessionReviewWiring } from '../review/session-review-wiring.ts';
import { createRadarWiring } from '../radar/radar-wiring.ts';
import { createCommunityWiring } from '../community/community-wiring.ts';
import { createMemoryAdmission, createSpawnGate } from '../spawn-gate.ts';
import { readMemoryHeadroom } from '../memory-probe.ts';
import { memoryReserveBytes } from '../core/memory-admission-core.ts';
import { diskReserveBytes } from '../core/disk-headroom-core.ts';
import type { Telemetry } from '../telemetry.ts';
import { createTeamReviewSpawn } from '../github/team-review-spawn.ts';
import { createTeamReviewWiring } from '../github/team-review-wiring.ts';
import { sweepLeftoverCheckouts } from '../github/team-review-checkouts.ts';
import { createPrGh } from '../github/pr-gh.ts';
import { createGithubIssueReader } from '../github/github-issue-reader.ts';
import { createBudgetSessionPauser } from '../session/session-budget-pause.ts';
import { createGithubUsageLedger } from '../github/github-usage-ledger.ts';
import { createRepoCache } from '../git/repo-cache.ts';
import { createPrFlowsWiring } from '../github/pr-flows-wiring.ts';
import { packLauncherRunsPath, packsStatePath } from '../packs/pack-files.ts';
import { createPackSources } from '../packs/pack-sources.ts';
import { examplePacksDir } from '../runtime-paths.ts';
import type { PackSessionFiles } from '../packs/pack-session-files.ts';
import { createPackData } from '../packs/pack-data.ts';
import { createPackLaunchers } from '../packs/launchers.ts';
import { createPackStore } from '../packs/pack-store.ts';
import { packPathsOf } from '../github/core/pr-flows-core.ts';
import { createPrFlowsExternal } from '../github/pr-flows-external.ts';
import { createPackSettings } from '../packs/pack-settings.ts';
import type { PackVault } from '../packs/pack-settings.ts';
import { NO_COMMAND_SETTINGS, createPackJobRunner } from '../packs/pack-command.ts';
import { createPackWorkerRunner, createPackWorkerSpawn, researchWorkerBlocker } from '../packs/pack-worker.ts';
import { decideTelegramNotification } from '../../notifications/channels/telegram.ts';
import { sendTelegramMessage } from '../telegram-transport.ts';
import { readTelegramTarget } from '../community/core/community-core.ts';
import { createPackEngines } from '../packs/pack-engine.ts';
import { packCommandRef } from '../packs/core/pack-core.ts';
import { packEntryOwner } from '../github/core/pr-flows-core.ts';
import type { PackCommandKind } from '../../shared/contracts/pack.ts';
import { createMyPrMergeabilityFix, createMyPrsWiring, createGuardedPrStaging, sweepKeepMergeableLeftovers } from '../github/my-prs-wiring.ts';
import { keepMergeableTimeoutSeconds } from '../github/core/my-prs-core.ts';
import { createSessionPrLinkWiring } from '../github/session-pr-link-wiring.ts';
import { createStarHintWiring } from '../star-hint-wiring.ts';
import { createWorkflowSpawn, createWorkflowsWiring } from '../workflows-wiring.ts';
import { WORKFLOW_NOTIFY_CATEGORY } from '../core/workflows-core.ts';
import { createGithubClock } from '../github/github-clock.ts';
import { createGithubStatus, createProviderStatus } from '../github/github-status.ts';
import { createGithubStoreWiring } from '../github/github-store-wiring.ts';
import type { GithubSourceReader } from '../github/github-source.ts';
import { GITHUB_CLOCK_INTERVAL_MINUTES } from '../github/core/github-clock-core.ts';
import { createUsageWiring, USAGE_WAREHOUSE_RETAIN_DAYS } from '../usage/usage-wiring.ts';
import { createLaneLedger } from '../usage/usage-lane-ledger.ts';
import { createTraceWiring } from '../trace-wiring.ts';
import { createTraceChangeBroadcast } from '../trace-control.ts';
import { createUploadsWiring } from '../uploads-wiring.ts';
import { errorMessage } from '../../shared/text.ts';
import { repoNotesRefFor } from '../commit-sessions.ts';
import { laneAccessConfigFor } from '../lanes/core/lane-permissions-core.ts';
import type { GithubAppGrants } from '../lanes/core/lane-permissions-core.ts';
import { clock as timeClock } from '../../shared/clock.ts';
import { PACK_SCHEDULED_SESSIONS_DEFAULT } from '../../shared/settings-ranges.ts';

const RACE_JUDGE_TOOLS = Object.freeze(['Read', 'Glob', 'Grep', 'Write']);
const SESSION_REVIEW_TOOLS = RACE_JUDGE_TOOLS;
const RACE_CHECK_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

interface BackendLaneOptions {
  branchGcWiringOptions?: Record<string, unknown>;
  usageWiringOptions?: Record<string, unknown>;
}

interface BackendLaneDependencies {
  packVault: PackVault;
  config: GlimmervoidConfig;
  rebaseSigningArgs: (worktreePath: string) => Promise<string[]>;
  frameSecret: Buffer;
  appVersion: string;
  configStore: ConfigStore;
  githubAppGrants: GithubAppGrants;
  githubUserCredential: () => Promise<{ token: string } | null>;
  githubSource: GithubSourceReader;
  sessions: Map<string, Session>;
  agentSessions: Map<string, Session>;
  reviewSessions: Map<string, Session>;
  investigationSessions: Map<string, Session>;
  closeSessionDataClients: (id: string) => void;
  hookRouter: HookRouter;
  getHookPort: () => number | null;
  dashboardPort: () => number;
  broadcastControl: ControlBroadcast;
  onControlConnection: (handleConnection: ControlConnectionHandler) => void;
  viewerControlClientCount: () => number;
  isViewerConnected: () => boolean;
  options: BackendLaneOptions;
  notificationManager: { trigger(sessionName: string, category: string, message: string): unknown };
  telemetry: Telemetry;
  logger: Console;
  provenanceWriterId: () => Promise<string>;
  renameSessionFromTaskTitle?: (session: Session, proposedName: string) => void;
  operatorSessionNames?: () => readonly string[];
  retitleProvisionalBoard?: (boardId: string, provisionalTitle: string, title: string, namedForSessionId: string) => Promise<boolean>;
  packSessionFiles: Pick<PackSessionFiles, 'sync'>;
}

function createBackendLanes(dependencies: BackendLaneDependencies) {
  const {
    packVault,
    config,
    rebaseSigningArgs,
    frameSecret,
    configStore,
    githubAppGrants,
    githubUserCredential,
    githubSource,
    sessions,
    agentSessions,
    reviewSessions,
    investigationSessions,
    closeSessionDataClients,
    hookRouter,
    getHookPort,
    dashboardPort,
    broadcastControl,
    onControlConnection,
    viewerControlClientCount,
    isViewerConnected,
    options,
    notificationManager,
    telemetry,
    logger,
    provenanceWriterId,
    packSessionFiles,
  } = dependencies;
  const memoryAdmission = createMemoryAdmission({
    readHeadroom: () => readMemoryHeadroom(),
    reserveBytesFor: (kind) => memoryReserveBytes(configStore.config, kind),
    warn: (message) => logger.warn(message),
  });
  const spawnGate = createSpawnGate({ memoryAdmission });
  const ownedPaths = createOwnedPathsLedger({ filePath: glimmervoidStatePath('owned-paths.json'), log: logger });
  const protectedSessionIds = (): ReadonlySet<string> => new Set([
    ...config.projects.map((project) => project.id),
    ...allLiveSessions().map((session) => session.id),
  ].flatMap((sessionId) => [sessionId, sanitizeWorktreeName(sessionId)]));
  const provenanceNotesRef = async (projectPath: string): Promise<string | null> => (configStore.config.shareCommitProvenance === false ? null : repoNotesRefFor(projectPath, await provenanceWriterId()));
  const gitWorkspace = createGitWorkspace({
    rerere: true, ownedPaths, removalGuard: { protectedSessionIds }, log: logger, provenanceNotesRef, rebaseSigningArgs,
    githubPushToken: async () => (await githubUserCredential())?.token ?? null,
    readDiskReserveBytes: () => diskReserveBytes(configStore.config),
  });
  const gitWorkspaceSync = createGitWorkspaceSync({ ownedPaths, removalGuard: { protectedSessionIds }, log: logger });
  const laneLedger = createLaneLedger({
    ledgerPath: glimmervoidStatePath('usage-lanes.json'),
    retainDays: USAGE_WAREHOUSE_RETAIN_DAYS,
    logger,
  });
  void laneLedger.load();
  const recordLane = laneLedger.record;
  const raceSessions = new Map<string, Session>();
  const liveSessionMaps = (): Map<string, Session>[] => [
    sessions, agentSessions, reviewSessions, investigationSessions, taskTitleSessions, raceSessions,
  ];
  const allLiveSessions = (): Session[] => liveSessionMaps().flatMap((sessionsById) => [...sessionsById.values()]);
  const findLiveSession = (id: string): Session | null => {
    for (const sessionsById of liveSessionMaps()) {
      const session = sessionsById.get(id);
      if (session) return session;
    }
    return null;
  };
  const liveWorktreePaths = async (): Promise<Set<string>> => new Set(await Promise.all(allLiveSessions()
    .flatMap((session) => [session.worktreeDir, session.path])
    .filter((sessionDirectory): sessionDirectory is string => Boolean(sessionDirectory))
    .map((sessionDirectory) => comparableDirectoryPath(sessionDirectory))));
  const branchGc = createBranchGcWiring({
    config,
    gitWorkspace,
    liveSessionIds: () => new Set(allLiveSessions().map((session) => session.id)),
    liveWorktreePaths,
    ...(options.branchGcWiringOptions || {}),
  });
  const laneTelemetry: Pick<Telemetry, 'capture'> = telemetry;
  const getLaneAccessConfig = (repositoryFullName: string | null) => laneAccessConfigFor(configStore.config, githubAppGrants, repositoryFullName);
  const posthog = createRadarWiring({
    config,
    getLaneAccessConfig,
    investigationSessions,
    closeSessionDataClients,
    hookRouter,
    getHookPort,
    spawnGate,
    recordLane,
    gitWorkspace,
    broadcast: broadcastControl,
    telemetry: laneTelemetry,
    accountHomeFor: laneAccountHomeFor(() => configStore.config, 'radar'),
  });
  const community = createCommunityWiring({
    config, githubAppGrants, broadcast: broadcastControl, homeDir: glimmervoidHomeDir(), log: logger,
    controlClientCount: viewerControlClientCount,
    spawnDependencies: { investigationSessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane, accountHomeFor: laneAccountHomeFor(() => configStore.config, 'community') },
    packs: { packsInUse: () => packStore.packsInUse(), commandSettings: (pack, commandRef) => packSettings.commandSettings(pack, commandRef) },
  });
  const providerStatus = createProviderStatus({ log: logger, onChange: () => broadcastPacksIfChanged() });
  const githubStatus = createGithubStatus({ providerStatus });
  const githubClock = createGithubClock({ baseIntervalMs: GITHUB_CLOCK_INTERVAL_MINUTES * 60000, log: logger, githubStatus });
  const glimmervoidHome = glimmervoidHomeDir();
  const githubUsage = createGithubUsageLedger({ homeDir: glimmervoidHome, readAccountPool: () => githubStore.readAccountRateLimit(), log: logger });
  const github = createPrGh(glimmervoidHome, undefined, githubUsage.recorder, undefined, githubSource);
  githubUsage.start(githubClock);
  const githubStore = createGithubStoreWiring({
    github,
    clock: githubClock,
    isDashboardConnected: isViewerConnected,
    broadcast: broadcastControl,
    log: logger,
  });
  const sharedRepoCacheRoot = path.join(glimmervoidHome, 'team-review-repos');
  const sharedRepoCache = createRepoCache({ rootDir: sharedRepoCacheRoot });
  const teamReview = createTeamReviewWiring({
    config, githubAppGrants, store: githubStore.laneStore,
    github,
    requestPrRefresh: githubStore.laneStore.requestRefresh,
    reviewSessions,
    closeSessionDataClients,
    hookRouter,
    getHookPort,
    spawnGate,
    recordLane,
    gitWorkspace,
    broadcast: broadcastControl,
    log: logger,
    clock: githubClock,
    repoCacheRoot: sharedRepoCacheRoot,
    repoCache: sharedRepoCache,
    telemetry: laneTelemetry,
    accountHomeFor: laneAccountHomeFor(() => configStore.config, 'team-review'),
  });
  const sessionPrLink = createSessionPrLinkWiring({ store: githubStore.laneStore, git: gitWorkspace, log: logger });
  const starHint = createStarHintWiring({ statePath: glimmervoidStatePath('feature-hints.json'), broadcast: broadcastControl, log: logger, controlClientCount: viewerControlClientCount });
  const myPrsWorkRoot = path.join(glimmervoidHome, 'my-prs-work');
  const myPrs = createMyPrsWiring({
    config, github, store: githubStore.laneStore, log: logger, clock: githubClock,
    broadcast: (frame) => {
      broadcastControl(frame);
      if (frame.type === 'my-prs-status') void prFlows.applyRules();
    },
    sweepLeftovers: () => sweepKeepMergeableLeftovers({ workRoot: myPrsWorkRoot, repoCache: sharedRepoCache, gitWorkspace, log: logger }),
    fixMergeability: createMyPrMergeabilityFix({
      requestPrRefresh: githubStore.laneStore.requestRefresh,
      workRoot: myPrsWorkRoot,
      timeoutSeconds: () => keepMergeableTimeoutSeconds(config),
      repoCache: sharedRepoCache,
      log: logger,
      spawnSession: createTeamReviewSpawn({
        reviewSessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane,
        laneName: 'my-prs', hookToolConfig: config,
      }),
    }),
  });
  const packStore = createPackStore({ homeDir: glimmervoidHome, statePath: packsStatePath(glimmervoidHome), env: process.env, log: logger, frameSecret });
  packStore.setProviderStatuses(providerStatus.statuses);
  const packSources = createPackSources({
    homeDir: glimmervoidHome, env: process.env, examplePacksDir, log: logger, packRows: () => packStore.statusFrame().packs, isApproved: (fingerprint) => packStore.isApproved(fingerprint),
    freshOperatorMcpServerNames: packStore.freshOperatorMcpServerNames,
    onChange: async () => {
      await packStore.rescanHomePacks();
      broadcastPacksIfChanged();
    },
  });
  packStore.setSourceRows(packSources.rows);
  const packSettings = createPackSettings({ homeDir: glimmervoidHome, vault: packVault, approvedPack: (packName) => packStore.approvedPack(packName) });
  const packCommandSettings = async (kind: PackCommandKind, commandId: string) => {
    const owner = packEntryOwner(commandId);
    const pack = owner === null ? null : packStore.packInUse(owner.packName);
    return owner === null || pack === null ? NO_COMMAND_SETTINGS : packSettings.commandSettings(pack, packCommandRef(kind, owner.localId));
  };
  const packData = createPackData({ homeDir: glimmervoidHome, panelPackDir: (packName) => packStore.panelPackDir(packName), packDirInUse: (packName) => packStore.packDirInUse(packName), onWritten: (pack, key, value) => broadcastControl({ type: 'pack-data-changed', pack, key, value }) });
  let lastPacksFrameText = '';
  const broadcastPacksIfChanged = () => {
    const frame = packStore.statusFrame();
    const frameText = JSON.stringify(frame);
    if (frameText === lastPacksFrameText) return;
    lastPacksFrameText = frameText;
    broadcastControl(frame);
  };
  const packJobs = createPackJobRunner({
    homeDir: glimmervoidHome, packInUse: (packName) => packStore.packInUse(packName), commandSettings: (pack, commandRef) => packSettings.commandSettings(pack, commandRef),
    saveOutput: packData.setFromJob, log: logger,
  });
  const packResearchBlocker = () => researchWorkerBlocker(getLaneAccessConfig(null), process.env);
  const runPackWorker = createPackWorkerRunner({
    spawn: createPackWorkerSpawn({
      sessions: investigationSessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane, hookToolConfig: config,
      getLaneAccessConfig: () => getLaneAccessConfig(null), accountHomeFor: laneAccountHomeFor(() => configStore.config, 'packs'),
    }),
    commandSettings: (pack, commandRef) => packSettings.commandSettings(pack, commandRef), researchBlocker: packResearchBlocker, budgetHoldReason: () => usage.readBudgetHoldReason(),
  });
  const notifyFromPack = (packName: string, text: string) => {
    const message = `${packName}: ${text}`;
    broadcastControl({ type: 'notify', session: `pack:${packName}`, category: 'packs', message, escalationCount: 0 });
    const { botToken, chatId } = readTelegramTarget(configStore.config);
    if (decideTelegramNotification({ botToken, chatId, connectionCount: viewerControlClientCount() }).send) void sendTelegramMessage({ botToken, chatId, text: message, tag: 'packs' });
  };
  const packEngines = createPackEngines({
    homeDir: glimmervoidHome, packStore, packData, commandSettings: (pack, commandRef) => packSettings.commandSettings(pack, commandRef), runOnce: packJobs.runOnce, runWorker: runPackWorker,
    notify: notifyFromPack, onAttentionChanged: broadcastPacksIfChanged, log: logger, now: timeClock.nowMs,
  });
  packStore.setAttentionLookup(packEngines.isAttentionRaised);
  let lastPackResearchBlocker = packResearchBlocker();
  const tellEnginesOfWorkerAccess = () => {
    const blocker = packResearchBlocker();
    if (blocker === lastPackResearchBlocker) return;
    lastPackResearchBlocker = blocker;
    packEngines.workerAccessChanged();
  };
  const packLaunchers = createPackLaunchers({
    packStore, projectPaths: () => configStore.config.projects.map((project) => project.path || '').filter(Boolean),
    originUrl: (projectPath) => gitWorkspace.originUrl({ projectPath }), operatorSaneYolo: () => configStore.config.saneYolo !== false,
    onResolved: broadcastPacksIfChanged, log: logger,
    runsPath: packLauncherRunsPath(glimmervoidHome),
    isSessionLive: (sessionId) => { const session = sessions.get(sessionId); return session !== undefined && KILLABLE_STATES.includes(session.state); },
    liveSessionNames: () => [...sessions.values(), ...agentSessions.values()].map((session) => session.name),
    maxScheduledSessions: () => configStore.config.packScheduledSessionsMax ?? PACK_SCHEDULED_SESSIONS_DEFAULT,
    timezone: () => timeClock.timezone(),
    runJob: packJobs.runJob,
    budgetHoldReason: () => usage.readBudgetHoldReason(),
  });
  const prFlows = createPrFlowsWiring({
    statePath: path.join(glimmervoidHome, 'pr-flows-state.json'), openPrs: () => myPrs.getStatus().prs.filter((pr) => pr.state === 'OPEN'),
    linkedSession: (pullRequestKey) => sessionLinkedToPr(sessions.values(), pullRequestKey),
    readConfigFile: async () => parseJsonOrNull(await fs.promises.readFile(configStore.configPath, 'utf8').catch(() => 'null')),
    appendRule: async (rule) => Boolean(await configStore.saveAsync((savedConfig) => {
      const current = PrFlowsSettings.safeParse(savedConfig.prFlows ?? {});
      if (!current.success) return ABORT_CONFIG_SAVE;
      savedConfig.prFlows = { ...current.data, rules: [...(current.data.rules ?? []), rule] };
      return undefined;
    })),
    github, external: createPrFlowsExternal({ homeDir: glimmervoidHome, commandSettings: packCommandSettings }), broadcast: broadcastControl, log: logger,
    reportUrlFor: (runId) => `http://127.0.0.1:${dashboardPort()}${prActionReportPath(runId)}`,
    loadPacks: async (configFile) => {
      packStore.setListedPaths(packPathsOf(configFile));
      const approvedPacks = await packStore.approvedPacks();
      broadcastPacksIfChanged();
      return approvedPacks;
    },
  });
  const workflowsWorkRoot = path.join(glimmervoidHome, 'workflows-work');
  const workflows = createWorkflowsWiring({
    config, notificationManager, store: githubStore.laneStore, log: logger, clock: githubClock,
    github: {
      ...github,
      addPrLabel: async (action) => {
        const applied = await github.addPrLabel(action);
        if (applied.ok) githubStore.laneStore.requestRefresh(comparablePrKey(action));
        return applied;
      },
    },
    sweepLeftovers: () => sweepLeftoverCheckouts({ worktreeRoot: workflowsWorkRoot, workRoot: workflowsWorkRoot, keepPaths: new Set(), repoCache: sharedRepoCache, gitWorkspace, log: logger }),
    spawnSession: createWorkflowSpawn({
      workRoot: workflowsWorkRoot,
      log: logger,
      repoCache: sharedRepoCache,
      github,
      mergeProbe: gitWorkspace,
      notify: ({ sessionName, message }) => { notificationManager.trigger(sessionName, WORKFLOW_NOTIFY_CATEGORY, message); },
      staging: createGuardedPrStaging({
        repoCache: sharedRepoCache,
        spawnSession: createTeamReviewSpawn({
          reviewSessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane,
          laneName: 'workflows', hookToolConfig: config,
        }),
      }),
    }),
  });
  const races = createRaceWiring({
    store: createRaceStore({ directory: path.join(glimmervoidHome, 'races'), log: logger }),
    git: gitWorkspace,
    integrationBranch: () => configuredIntegrationBranch(configStore.config),
    broadcast: broadcastControl,
    log: logger,
    sessionStateOf: (sessionId) => findLiveSession(sessionId)?.state ?? REMOVED_CONTESTANT,
    sessionWatchOf: (sessionId) => {
      const session = findLiveSession(sessionId);
      if (!session) return null;
      return { state: session.state, stateSince: session.stateSince, waitingOn: session._conversationApproval?.summary ?? null };
    },
    worktreeOf: (sessionId) => findLiveSession(sessionId)?.worktreeDir ?? null,
    transitionsOf: (sessionId) => findLiveSession(sessionId)?.auditLog.flatMap((entry) => (typeof entry.to === 'string' && typeof entry.timestamp === 'number' ? [{ to: entry.to, at: entry.timestamp }] : [])) ?? null,
    usageLookup: () => usage.sessionUsageLookup(),
    diffOf: contestantDiff,
    statsOf: contestantDiffStats,
    judgeRoot: path.join(glimmervoidHome, 'race-judges'),
    reviewCases: createReviewCaseLibrary({ minedRoot: path.join(glimmervoidHome, 'review-cases'), legacySuitesRoot: path.join(glimmervoidHome, 'benchmarks'), store: githubStore.laneStore, log: logger }),
    runCheck: async ({ worktreeDir, check }) => {
      const startedAt = timeClock.nowMs();
      const run = await runCommandSafely(check.program, check.args, { cwd: worktreeDir, env: buildAllowlistedChildEnv(process.env, process.platform), timeoutMs: check.timeoutSeconds * 1000, maxBufferBytes: RACE_CHECK_MAX_BUFFER_BYTES });
      return checkOutcomeOf(check, run, timeClock.nowMs() - startedAt, worktreeDir);
    },
    spawnJudge: ({ setup, readPaths, ...request }) => createLaneSpawn({
      sessions: raceSessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane,
      laneName: 'race', getSaneYoloUnreadablePaths: () => configStore.config.saneYoloUnreadablePaths ?? [], getLaneAccessConfig,
      allowTools: RACE_JUDGE_TOOLS,
    })({
      ...request, agent: setup.agent, model: setup.model,
      extraArgs: [
        ...(setup.agent === 'claude-code' ? ['--allowedTools', ...readPaths.flatMap((readPath) => ['Read', 'Glob', 'Grep'].map((tool) => absolutePathReadRule(readPath).replace(/^Read/, tool)))] : []),
        ...selectionArgs({ agent: setup.agent, model: null, options: setup.options }),
      ],
    }),
  });

  const sessionReview = createSessionReviewWiring({
    getSessionReviewConfig: () => configStore.config.sessionReview,
    broadcastControl,
    logger,
    spawnReviewer: ({ reviewer, readPaths, ...request }) => createLaneSpawn({
      sessions: reviewSessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane,
      laneName: 'session-review', getSaneYoloUnreadablePaths: () => configStore.config.saneYoloUnreadablePaths ?? [], getLaneAccessConfig,
      allowTools: SESSION_REVIEW_TOOLS,
    })({
      ...request, agent: reviewer.agent, model: reviewer.model,
      extraArgs: reviewer.agent === 'claude-code' ? ['--allowedTools', ...readPaths.flatMap((readPath) => ['Read', 'Glob', 'Grep'].map((tool) => absolutePathReadRule(readPath).replace(/^Read/, tool)))] : [],
    }),
  });

  const traceWiring = createTraceWiring({
    logger,
    debug: () => configStore.getSettings().debugMode === true,
  });
  const uploadsWiring = createUploadsWiring({
    liveSessionIds: () => new Set(allLiveSessions().map((session) => session.id)),
  });
  const traceChangeBroadcast = createTraceChangeBroadcast({ source: traceWiring, broadcast: broadcastControl });
  traceWiring.on('trace-appended', ({ id, opensOperatorTurn, usageLimit, transcriptPath }) => {
    if (transcriptPath !== null && allLiveSessions().some((session) => session.id === id && session.agentId === 'claude-code')) usage.nudgeSession(transcriptPath);
    if (opensOperatorTurn) sessions.get(id)?.noteChatPromptRecorded();
    if (usageLimit !== null) sessions.get(id)?.noteUsageLimit(usageLimit);
  });
  const taskTitleSessions = new Map<string, Session>();
  const taskTitleRefiner = createTaskTitleRefiner({
    getConfig: () => configStore.config,
    logger,
    renameSession: dependencies.renameSessionFromTaskTitle,
    sessionNames: dependencies.operatorSessionNames,
    retitleBoard: dependencies.retitleProvisionalBoard,
    spawnLane: createLaneSpawn({
      sessions: taskTitleSessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane,
      laneName: 'task-title', allowTools: TASK_TITLE_LANE_TOOLS, getSaneYoloUnreadablePaths: () => configStore.config.saneYoloUnreadablePaths ?? [], getLaneAccessConfig,
      accountHomeFor: laneAccountHomeFor(() => configStore.config, 'task-title'),
    }),
  });

  const budgetHoldReleaseListeners = new Set<() => void>();
  const pauseSessionsForBudget = createBudgetSessionPauser(allLiveSessions, timeClock.nowMs);
  const usage = createUsageWiring({
    config,
    sessions,
    broadcast: broadcastControl,
    warehousePath: glimmervoidStatePath('usage-warehouse.json'),
    snapshotPath: glimmervoidStatePath('usage-scan-snapshot.json'),
    appVersion: dependencies.appVersion,
    laneMap: () => laneLedger.laneMap(),
    telemetry,
    budgetStatePath: glimmervoidStatePath('usage-budget-state.json'),
    onBudgetHold: (phase) => {
      if (phase === 'end') {
        for (const listener of budgetHoldReleaseListeners) listener();
        packEngines.workerAccessChanged();
      }
      return pauseSessionsForBudget(phase);
    },
    logger,
    debug: () => configStore.getSettings().debugMode === true,
    ...(options.usageWiringOptions || {}),
  });
  onControlConnection(() => {
    void usage.start();
  });
  const fixedLaneEntries = {
    'branch-gc': branchGc,
    posthog,
    community,
    'team-review': teamReview,
    'my-prs': myPrs,
    workflows,
    usage,
    'task-title': taskTitleRefiner,
    trace: traceWiring,
  };
  const fixedLanes = new Map<string, unknown>(Object.entries(fixedLaneEntries));
  type LaneMap = typeof fixedLaneEntries;

  function current<K extends keyof LaneMap>(name: K): LaneMap[K];
  function current(name: string): unknown {
    return fixedLanes.get(name) || null;
  }

  function startRuntimeLanes(): void {
    const startSteps = [
      () => branchGc.start(),
      () => posthog.startPoller(),
      () => community.startPoller(),
      () => teamReview.startPoller(),
      () => myPrs.startPoller(),
      () => {
        const syncPackSessionFiles = () => packSessionFiles.sync(packStore.agentContributionsInUse()).then(
          ({ warnings }) => { for (const warning of warnings) logger.warn(`[packs] ${warning}`); },
          (error: unknown) => logger.warn(`[packs] could not write pack skills and context for sessions: ${errorMessage(error)}`),
        );
        packStore.on('changed', () => {
          broadcastPacksIfChanged();
          void syncPackSessionFiles();
          void providerStatus.track(packStore.statusUrlsInUse());
          void packLaunchers.refresh();
          packEngines.sync();
          void prFlows.applyRules();
        });
        const forgetRemovedPackData = () => packData.forgetRemovedPacks().catch((error: unknown) => logger.warn(`[packs] could not delete the stored data of removed packs: ${errorMessage(error)}`));
        packStore.on('removed', forgetRemovedPackData);
        packStore.start().then(forgetRemovedPackData, (error: unknown) => logger.warn(`[packs] start failed: ${errorMessage(error)}`));
        packSources.start().catch((error: unknown) => logger.warn(`[packs] could not read pack sources: ${errorMessage(error)}`));
      },
      () => workflows.startPoller(),
      () => void deleteRetiredBenchmarkRuns(glimmervoidHome, gitWorkspace, logger),
      () => void deleteRetiredPlans(glimmervoidStatePath('plans'), logger),
      () => void deleteRetiredIssuesCache(glimmervoidHome, logger),
      () => void deleteRetiredRemoteSessionData(glimmervoidHome, glimmervoidStatePath('agent-logins'), logger),
      () => void races.loadRaces(raceIdsOf(configStore.config.projects)).then(() => races.startWatching()),
      () => void deleteRetiredWargamesSeats(configStore.retiredWargamesMatchFolders, logger),
      () => traceWiring?.start().catch((error: unknown) => logger.warn(`[trace] start failed: ${errorMessage(error)}`)),
      () => uploadsWiring.start().catch((error: unknown) => logger.warn(`[uploads] start failed: ${errorMessage(error)}`)),
    ];
    for (const start of startSteps) start();
  }

  function restartServiceLanes(): void {
    const restartSteps = [
      () => branchGc.restartIfConfigChanged(),
      () => posthog.restartIfConfigChanged(),
      () => community.restartIfConfigChanged(),
      () => teamReview.restartIfConfigChanged(),
      () => myPrs.restartIfConfigChanged(),
      () => workflows.restartIfConfigChanged(),
      () => usage.restartIfConfigChanged(),
      tellEnginesOfWorkerAccess,
    ];
    for (const restart of restartSteps) restart();
  }

  return {
    packSettings,
    allLiveSessions,
    liveWorktreePaths,
    findLiveSession,
    raceSessions,
    races,
    branchGc,
    taskTitleRefiner,
    taskTitleSessions,
    current,
    starHint,
    budgetHoldReason: () => usage.budgetHoldReason(),
    readBudgetHoldReason: () => usage.readBudgetHoldReason(),
    onBudgetHoldReleased: (listener: () => void) => { budgetHoldReleaseListeners.add(listener); },
    readGithubIssue: createGithubIssueReader(githubStore.laneStore),
    gitWorkspace,
    gitWorkspaceSync,
    ownedPaths,
    githubStore,
    investigationSessions,
    posthog,
    recordLane,
    restartServiceLanes,
    reviewSessions,
    spawnGate,
    memoryAdmission,
    teamReview,
    myPrs,
    prFlows,
    packStore,
    packSources,
    packData,
    packLaunchers,
    packEngines,
    community,
    workflows,
    startRuntimeLanes,
    attachSessionPrLink: (session: Session) => sessionPrLink.attachSession(session),
    traceWiring,
    uploadsWiring,
    traceChangeBroadcast,
    usage,
    sessionReview,
  };
}

export { createBackendLanes };
export type { BackendLaneOptions };
