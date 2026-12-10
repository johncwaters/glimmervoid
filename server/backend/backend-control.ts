import type { GithubAppGrants } from '../lanes/core/lane-permissions-core.ts';
import type { GithubLaneStore } from '../github/github-store-wiring.ts';
import type { GithubPrsFreshness } from '../../shared/contracts/github-polling.ts';
import type { GithubPrsFrame } from '../../shared/contracts/github-prs.ts';
import type { WebSocket } from 'ws';
import type { Session } from '../../session/sessions.ts';
import type { ControlBroadcast, ControlConnectionHandler, FlushedControlBroadcast } from './backend-websockets.ts';
import type { ConfigStore, GlimmervoidConfig, ProjectEntry } from '../config-store.ts';
import { registerControlHandlers } from '../control-handlers.ts';
import path from 'node:path';
import { glimmervoidHomeDir } from '../config-store.ts';
import { createStartPicksStore } from '../start-picks-store.ts';
import { createStudioGuideStore } from '../board-session/studio-guide-store.ts';
import type { RaceLauncher } from '../race/race-launch.ts';
import type { BranchWiring } from '../board-session/branch-wiring.ts';
import type { WargamesLauncher } from '../wargames/wargames-launch.ts';
import type { CommunityActionControl, ControlHandlerDeps, MyPrMergeControl, RadarFixControl, SessionWakesControl, TeamReviewActionControl } from '../control-handlers.ts';
import type { ReplayLog } from '../core/control-replay-core.ts';
import type { TelegramDeliveryControl } from '../core/telegram-delivery-core.ts';
import type { TeamReviewStatus } from '../../shared/contracts/team-review.ts';
import type { MyPrsSnapshot } from '../../shared/contracts/my-prs.ts';
import type { UpdateJournal } from '../../shared/contracts/update-journal.ts';
import type { PlanLimitsVendor, ServerMessageOf } from '../../shared/contracts/control-messages.ts';
import type { CollectionName } from '../../shared/contracts/control/message-classes.ts';
import type { UpdateApplyOutcome } from '../update-apply.ts';
import type { UpdateStatus } from './backend-update.ts';
import type { TerminalColors } from '../../session/core/terminal-color-query.ts';
import type { TracePage, TracePageRequest } from '../trace-wiring.ts';
import type { Telemetry } from '../telemetry.ts';
import { errorMessage } from '../../shared/text.ts';
import type { SessionDocsPort } from '../session/session-docs-wiring.ts';
import type { WhiteboardPort } from '../whiteboard/whiteboard-wiring.ts';
import type { ReviewPort } from '../review/review-wiring.ts';
import type { ChangeMapService } from '../change-map/change-map-wiring.ts';
import type { SecretsBroker } from '../secrets/secrets-broker.ts';
import type { SecretSourceTestResult } from '../../shared/contracts/secrets.ts';
import type { GithubConnection, GithubConnectionAction } from '../../shared/contracts/watcher-link.ts';
import type { CommitSigning } from '../commit-signing.ts';
import type { VerificationWiring } from '../verification/verification-wiring.ts';
import type { SessionReviewWiring } from '../review/session-review-wiring.ts';
import type { HostReadyReader } from '../ready-host.ts';
import type { CodemapService } from '../codemap/codemap-wiring.ts';
import type { StudioReposStore } from '../board-session/studio-repos-store.ts';
import type { BoardAsks } from '../whiteboard/board-ask.ts';
import type { Director } from '../board-session/director.ts';

interface SnapshotLane {
  snapshotMessage: () => Record<string, unknown>;
}

interface LaneReader {
  githubStore: { snapshotMessage: () => GithubPrsFrame; getFreshness: () => GithubPrsFreshness; laneStore: Pick<GithubLaneStore, 'requestViewer' | 'requestViewerTeams'> };
  starHint: NonNullable<ControlHandlerDeps['starHint']>;
  prFlows: NonNullable<ControlHandlerDeps['prFlows']>;
  packStore: NonNullable<ControlHandlerDeps['packs']>;
  packData: NonNullable<ControlHandlerDeps['packData']>;
  packSettings: NonNullable<ControlHandlerDeps['packSettings']>;
  packSources: NonNullable<ControlHandlerDeps['packSources']>;
  packLaunchers: NonNullable<ControlHandlerDeps['packLaunchers']>;
  races: NonNullable<ControlHandlerDeps['races']>;
  wargames: NonNullable<ControlHandlerDeps['wargames']>;
  readGithubIssue: NonNullable<ControlHandlerDeps['readGithubIssue']>;
}

interface RadarControl extends RadarFixControl {
  getStatus: () => Record<string, unknown> | null;
  setIssueStatus: (args: { projectId: string; issueId: string; action: string }) => Promise<Record<string, unknown>>;
  archiveInvestigation: (args: { id: string }) => Promise<Record<string, unknown>>;
}

interface CommunityControl extends CommunityActionControl {
  getStatus: () => Record<string, unknown> | null;
}

interface TeamReviewControl extends TeamReviewActionControl {
  getStatus: () => TeamReviewStatus | null;
}

interface UsageControl {
  getSessionsMessage: () => Record<string, unknown> | null;
  getCachedReport: () => Record<string, unknown> | null;
  requestReport: (args: { days?: number; force?: boolean; requestId?: string | null }) => Promise<Record<string, unknown>>;
  getPlanLimitsMessage: (vendor?: PlanLimitsVendor) => Record<string, unknown> | null;
  getAccountPlanLimitsMessages: () => readonly Record<string, unknown>[];
  getSessionMeterMessages: () => readonly Record<string, unknown>[];
}

interface BackendControlDependencies {
  onControlConnection: (handleConnection: ControlConnectionHandler) => void;
  sessions: Map<string, Session>;
  agentSessions: Map<string, Session>;
  markChildWorktreeDiscard: (childId: string) => void;
  sessionWakes: SessionWakesControl;
  githubAppGrants: GithubAppGrants;
  githubUserCredential: () => Promise<{ token: string } | null>;
  config: GlimmervoidConfig;
  configStore: ConfigStore;
  broadcastControl: ControlBroadcast;
  broadcastControlFlushed: FlushedControlBroadcast;
  flushCollection?: (collection: CollectionName) => void;
  controlReplayLog: ReplayLog;
  agentAccounts: NonNullable<ControlHandlerDeps['agentAccounts']>;
  remoteSetup: NonNullable<ControlHandlerDeps['remoteSetup']>;
  telegramDelivery: TelegramDeliveryControl;
  generateProjectId: () => string;
  makeSession: (project: ProjectEntry, config: GlimmervoidConfig) => Session;
  wireSessionEvents: (session: Session) => void;
  applyConfigReload: (config: GlimmervoidConfig) => void;
  applySettingsReload: (config: GlimmervoidConfig) => void;
  requestShutdown: () => unknown;
  requestRestart: () => unknown;
  acknowledgeSeenAlert: (sessionId: string) => void;
  setTerminalColors: (colors: TerminalColors) => void;
  buildHealthSnapshot: () => Record<string, unknown>;
  getUpdateStatus: () => UpdateStatus | null;
  getUpdateJournal: () => UpdateJournal;
  getPostTurnLeftoversNotice: () => ServerMessageOf<'post-turn-leftovers'> | null;
  recheckPostTurnLeftovers: () => void;
  checkNow: () => Promise<UpdateStatus>;
  applyUpdate: () => Promise<UpdateApplyOutcome>;
  noteRestartRequested: () => void;
  laneAssembly: LaneReader;
  posthog: RadarControl;
  teamReview: TeamReviewControl;
  community: CommunityControl;
  myPrs: MyPrMergeControl & { getStatus: () => MyPrsSnapshot };
  usage: UsageControl;
  readTracePage: ((glimmervoidSessionId: string, request: TracePageRequest) => Promise<TracePage>) | null;
  sessionDocs: SessionDocsPort;
  sessionPreviews?: { snapshotMessage: () => Record<string, unknown> } | null;
  sessionDisplays?: { snapshotMessage: () => Record<string, unknown>; close: (sessionId: string, shownAt: number) => void } | null;
  secrets: SecretsBroker;
  testSecretSource: (lookIn: string) => Promise<SecretSourceTestResult>;
  githubConnection: (action: GithubConnectionAction) => Promise<GithubConnection | null>;
  commitSigning: Pick<CommitSigning, 'act'>;
  hostReady: HostReadyReader;
  whiteboards: Pick<WhiteboardPort, 'handleOperator' | 'snapshotMessage' | 'tiles' | 'readPlanBoard' | 'putWithoutReadCheck'>;
  director: Pick<Director, 'verdictsOf' | 'answerProgress' | 'progressAnswersFor'> | null;
  studioRepos: Pick<StudioReposStore, 'repos' | 'setBranchAgent'> | null;
  noteStudioShown: (socket: WebSocket, isShown: boolean) => void;
  codemap: Pick<CodemapService, 'boxesOfSession' | 'boxRectsOf' | 'setFolderOpen' | 'branchTargetOf' | 'openArea' | 'repoOfBox' | 'listedRepos' | 'mapBoardIdOfRepo' | 'studioAreas' | 'boxesOfStudioPaths'> | null;
  boardAsks: Pick<BoardAsks, 'answer' | 'openAsksOf'> | null;
  reviews: ReviewPort;
  changeMaps: ChangeMapService;
  verification: Pick<VerificationWiring, 'latestRun'>;
  sessionReview: Pick<SessionReviewWiring, 'latest' | 'run'>;
  serverBuild: () => string;
  telemetry: Pick<Telemetry, 'capture' | 'captureException' | 'captureClientError' | 'requestDataDeletion'>;
  logger: Pick<Console, 'warn'>;
}

function createBackendControl(dependencies: BackendControlDependencies): { removeExitedSession: (id: string) => void; closeSession: (id: string) => Promise<{ ok: boolean; error?: string }>; raceLauncher: RaceLauncher; wargamesLauncher: WargamesLauncher; branches: BranchWiring } {
  const {
    onControlConnection,
    sessions,
    config,
    configStore,
    broadcastControl,
    controlReplayLog,
    laneAssembly,
    posthog,
    teamReview,
    community,
    myPrs,
    usage,
    logger,
  } = dependencies;

  const controlHandlers = registerControlHandlers(onControlConnection, {
    sessions,
    agentSessions: dependencies.agentSessions,
    markChildWorktreeDiscard: dependencies.markChildWorktreeDiscard,
    sessionWakes: dependencies.sessionWakes,
    githubAppGrants: dependencies.githubAppGrants,
    githubUserCredential: dependencies.githubUserCredential,
    config,
    configStore,
    broadcastControl,
    broadcastControlFlushed: dependencies.broadcastControlFlushed,
    flushCollection: dependencies.flushCollection,
    controlReplayLog,
    telegramDelivery: dependencies.telegramDelivery,
    generateProjectId: dependencies.generateProjectId,
    makeSession: dependencies.makeSession,
    wireSessionEvents: dependencies.wireSessionEvents,
    applyConfigReload: dependencies.applyConfigReload,
    applySettingsReload: dependencies.applySettingsReload,
    requestShutdown: dependencies.requestShutdown,
    requestRestart: dependencies.requestRestart,
    acknowledgeSeenAlert: dependencies.acknowledgeSeenAlert,
    setTerminalColors: dependencies.setTerminalColors,
    buildHealthSnapshot: dependencies.buildHealthSnapshot,
    getUpdateStatus: dependencies.getUpdateStatus,
    getUpdateJournal: dependencies.getUpdateJournal,
    getPostTurnLeftoversNotice: dependencies.getPostTurnLeftoversNotice,
    starHint: laneAssembly.starHint,
    recheckPostTurnLeftovers: dependencies.recheckPostTurnLeftovers,
    checkNow: dependencies.checkNow,
    applyUpdate: dependencies.applyUpdate,
    noteRestartRequested: dependencies.noteRestartRequested,
    getRadarStatus: () => posthog.getStatus(),
    posthogSetIssueStatus: (args) => posthog.setIssueStatus(args),
    radarArchiveInvestigation: (args) => posthog.archiveInvestigation(args),
    radarFixes: posthog,
    getTeamReviewStatus: () => teamReview.getStatus(),
    getCommunityStatus: () => community.getStatus(),
    getMyPrsStatus: () => myPrs.getStatus(),
    teamReview,
    community,
    myPrs,
    prFlows: laneAssembly.prFlows,
    packs: laneAssembly.packStore,
    packData: laneAssembly.packData,
    packSettings: laneAssembly.packSettings,
    packSources: laneAssembly.packSources,
    packLaunchers: laneAssembly.packLaunchers,
    races: laneAssembly.races,
    wargames: laneAssembly.wargames,
    readGithubIssue: laneAssembly.readGithubIssue,
    startPicks: createStartPicksStore({ filePath: path.join(glimmervoidHomeDir(), 'start-picks.json'), logger: console }),
    studioGuide: createStudioGuideStore({ filePath: path.join(glimmervoidHomeDir(), 'studio-guide.json'), logger: console }),
    githubStore: laneAssembly.githubStore,
    requestViewer: laneAssembly.githubStore.laneStore.requestViewer,
    requestViewerTeams: laneAssembly.githubStore.laneStore.requestViewerTeams,
    serverBuild: dependencies.serverBuild,
    telemetry: dependencies.telemetry,
    getUsageSessions: () => usage.getSessionsMessage(),
    getUsageReport: () => usage.getCachedReport(),
    requestUsageReport: (args) => usage.requestReport(args),
    getPlanLimits: () => [usage.getPlanLimitsMessage('claude'), usage.getPlanLimitsMessage('codex'), usage.getPlanLimitsMessage('kimi'), usage.getPlanLimitsMessage('antigravity'), ...usage.getAccountPlanLimitsMessages()],
    getSessionMeters: () => usage.getSessionMeterMessages(),
    readTracePage: dependencies.readTracePage,
    sessionDocs: dependencies.sessionDocs,
    sessionDisplays: dependencies.sessionDisplays ?? null,
    secrets: dependencies.secrets,
    testSecretSource: dependencies.testSecretSource,
    githubConnection: dependencies.githubConnection,
    commitSigning: dependencies.commitSigning,
    hostReady: dependencies.hostReady,
    whiteboards: dependencies.whiteboards,
    codemap: dependencies.codemap,
    studioRepos: dependencies.studioRepos,
    noteStudioShown: dependencies.noteStudioShown,
    boardAsks: dependencies.boardAsks,
    director: dependencies.director,
    reviews: dependencies.reviews,
    changeMaps: dependencies.changeMaps,
    verification: dependencies.verification,
    sessionReview: dependencies.sessionReview,
    agentAccounts: dependencies.agentAccounts,
    remoteSetup: dependencies.remoteSetup,
  });

  const sendLaneSnapshotOnConnect = (
    laneName: string,
    readLane: () => SnapshotLane | null,
  ): void => {
    onControlConnection((socket: WebSocket) => {
      if (socket.readyState !== 1) return;
      const lane = readLane();
      if (!lane) return;
      try {
        socket.send(JSON.stringify(lane.snapshotMessage()));
      } catch (sendError) {
        logger.warn(`[${laneName}] connect-time snapshot send failed: ${errorMessage(sendError)}`);
      }
    });
  };

  sendLaneSnapshotOnConnect('session-docs', () => dependencies.sessionDocs);
  sendLaneSnapshotOnConnect('session-previews', () => dependencies.sessionPreviews ?? null);
  sendLaneSnapshotOnConnect('session-displays', () => dependencies.sessionDisplays ?? null);
  sendLaneSnapshotOnConnect('secret-requests', () => ({ snapshotMessage: () => ({ type: 'secret-requests-snapshot', requests: dependencies.secrets.requestsSnapshot() }) }));
  sendLaneSnapshotOnConnect('secret-approvals', () => ({ snapshotMessage: () => dependencies.secrets.approvalsMessage() }));
  sendLaneSnapshotOnConnect('whiteboards', () => dependencies.whiteboards);

  return { removeExitedSession: controlHandlers.removeExitedSession, closeSession: controlHandlers.closeSession, raceLauncher: controlHandlers.raceLauncher, wargamesLauncher: controlHandlers.wargamesLauncher, branches: controlHandlers.branches };
}

export { createBackendControl };
