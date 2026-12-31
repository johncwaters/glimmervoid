import type { SessionDisplays } from '../session/session-displays.ts';
import type { GithubPrsFrame } from '../../shared/contracts/github-prs.ts';
import type { WebSocket } from 'ws';
import type { Session } from '../../session/sessions.ts';
import type { ControlBroadcast, ControlConnectionHandler, FlushedControlBroadcast } from './backend-websockets.ts';
import type { ConfigStore, GlimmervoidConfig, ProjectEntry } from '../config-store.ts';
import { registerControlHandlers } from '../control-handlers.ts';
import path from 'node:path';
import { glimmervoidHomeDir } from '../config-store.ts';
import { createStartPicksStore } from '../start-picks-store.ts';
import type { CloneJobs, ControlHandlerDeps, MyPrMergeControl, RadarFixControl, SessionWakesControl } from '../control-handlers.ts';
import type { ReplayLog } from '../core/control-replay-core.ts';
import type { TelegramDeliveryControl } from '../core/telegram-delivery-core.ts';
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
import type { SecretsBroker } from '../secrets/secrets-broker.ts';
import type { SecretSourceTestResult } from '../../shared/contracts/secrets.ts';
import type { GithubConnection, GithubConnectionAction } from '../../shared/contracts/watcher-link.ts';
import type { CommitSigning } from '../commit-signing.ts';
import type { VerificationWiring } from '../verification/verification-wiring.ts';
import type { SessionReviewWiring } from '../review/session-review-wiring.ts';
import type { HostReadyReader } from '../ready-host.ts';

interface SnapshotLane {
  snapshotMessage: () => Record<string, unknown>;
}

interface LaneReader {
  allLiveSessions: () => Session[];
  githubStore: { snapshotMessage: () => GithubPrsFrame };
  starHint: NonNullable<ControlHandlerDeps['starHint']>;
  prFlows: NonNullable<ControlHandlerDeps['prFlows']>;
  packStore: NonNullable<ControlHandlerDeps['packs']>;
  packData: NonNullable<ControlHandlerDeps['packData']>;
  packSettings: NonNullable<ControlHandlerDeps['packSettings']>;
  packSources: NonNullable<ControlHandlerDeps['packSources']>;
  packLaunchers: NonNullable<ControlHandlerDeps['packLaunchers']>;
  packEngines: NonNullable<ControlHandlerDeps['packEngines']>;
  readGithubIssue: NonNullable<ControlHandlerDeps['readGithubIssue']>;
}

interface RadarControl extends RadarFixControl {
  getStatus: () => Record<string, unknown> | null;
  setIssueStatus: (args: { projectId: string; issueId: string; action: string }) => Promise<Record<string, unknown>>;
  archiveInvestigation: (args: { id: string }) => Promise<Record<string, unknown>>;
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
  githubUserCredential: () => Promise<{ token: string } | null>;
  config: GlimmervoidConfig;
  configStore: ConfigStore;
  broadcastControl: ControlBroadcast;
  broadcastControlFlushed: FlushedControlBroadcast;
  flushCollection?: (collection: CollectionName) => void;
  controlReplayLog: ReplayLog;
  agentAccounts: NonNullable<ControlHandlerDeps['agentAccounts']>;
  remoteSetup: NonNullable<ControlHandlerDeps['remoteSetup']>;
  mintPhonePairingLink: NonNullable<ControlHandlerDeps['mintPhonePairingLink']>;
  telegramDelivery: TelegramDeliveryControl;
  webPush: NonNullable<ControlHandlerDeps['webPush']>;
  phoneAlerts: NonNullable<ControlHandlerDeps['phoneAlerts']>;
  generateProjectId: () => string;
  makeSession: (project: ProjectEntry, config: GlimmervoidConfig) => Session;
  wireSessionEvents: (session: Session) => void;
  applyConfigReload: (config: GlimmervoidConfig) => void;
  applySettingsReload: (config: GlimmervoidConfig) => void;
  requestShutdown: () => unknown;
  requestRestart: () => unknown;
  acknowledgeSeenAlert: (sessionId: string) => void;
  setTerminalColors: (colors: TerminalColors) => void;
  getUpdateStatus: () => UpdateStatus | null;
  getUpdateJournal: () => UpdateJournal;
  getPostTurnLeftoversNotice: () => ServerMessageOf<'post-turn-leftovers'> | null;
  recheckPostTurnLeftovers: () => void;
  checkNow: () => Promise<UpdateStatus>;
  applyUpdate: () => Promise<UpdateApplyOutcome>;
  noteRestartRequested: () => void;
  laneAssembly: LaneReader;
  posthog: RadarControl;
  myPrs: MyPrMergeControl & { getStatus: () => MyPrsSnapshot };
  usage: UsageControl;
  readTracePage: ((glimmervoidSessionId: string, request: TracePageRequest) => Promise<TracePage>) | null;
  sessionDocs: SessionDocsPort;
  sessionDisplays?: Pick<SessionDisplays, 'snapshotMessage' | 'close' | 'reopen' | 'hasShownPage' | 'answerChoice' | 'checkItem' | 'submitElement'> | null;
  secrets: SecretsBroker;
  testSecretSource: (lookIn: string) => Promise<SecretSourceTestResult>;
  githubConnection: (action: GithubConnectionAction) => Promise<GithubConnection | null>;
  commitSigning: Pick<CommitSigning, 'act'>;
  hostReady: HostReadyReader;
  machines: NonNullable<ControlHandlerDeps['machines']>;
  whiteboards: Pick<WhiteboardPort, 'handleOperator' | 'snapshotMessage' | 'tiles' | 'readPlanBoard' | 'putWithoutReadCheck'>;
  reviews: ReviewPort;
  verification: Pick<VerificationWiring, 'shownRun'>;
  sessionReview: Pick<SessionReviewWiring, 'latest' | 'latestHandback' | 'conflictError' | 'run' | 'deliverFindings'>;
  director?: ControlHandlerDeps['director'];
  serverBuild: () => string;
  telemetry: Pick<Telemetry, 'capture' | 'captureException' | 'captureClientError' | 'requestDataDeletion'>;
  logger: Pick<Console, 'warn'>;
}

function attachLaneSnapshotOnConnect(
  onControlConnection: (handleConnection: ControlConnectionHandler) => void,
  logger: Pick<Console, 'warn'>,
  laneName: string,
  readLane: () => SnapshotLane | null,
): void {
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
}

function createBackendControl(dependencies: BackendControlDependencies): { cloneJobs: CloneJobs; removeExitedSession: (id: string) => void } {
  const {
    onControlConnection,
    sessions,
    config,
    configStore,
    broadcastControl,
    controlReplayLog,
    laneAssembly,
    posthog,
    myPrs,
    usage,
    logger,
  } = dependencies;

  const controlHandlers = registerControlHandlers(onControlConnection, {
    sessions,
    agentSessions: dependencies.agentSessions,
    listAllSessions: laneAssembly.allLiveSessions,
    markChildWorktreeDiscard: dependencies.markChildWorktreeDiscard,
    sessionWakes: dependencies.sessionWakes,
    githubUserCredential: dependencies.githubUserCredential,
    config,
    configStore,
    broadcastControl,
    broadcastControlFlushed: dependencies.broadcastControlFlushed,
    flushCollection: dependencies.flushCollection,
    controlReplayLog,
    telegramDelivery: dependencies.telegramDelivery,
    webPush: dependencies.webPush,
    phoneAlerts: dependencies.phoneAlerts,
    generateProjectId: dependencies.generateProjectId,
    makeSession: dependencies.makeSession,
    wireSessionEvents: dependencies.wireSessionEvents,
    applyConfigReload: dependencies.applyConfigReload,
    applySettingsReload: dependencies.applySettingsReload,
    requestShutdown: dependencies.requestShutdown,
    requestRestart: dependencies.requestRestart,
    acknowledgeSeenAlert: dependencies.acknowledgeSeenAlert,
    setTerminalColors: dependencies.setTerminalColors,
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
    getMyPrsStatus: () => myPrs.getStatus(),
    myPrs,
    prFlows: laneAssembly.prFlows,
    packs: laneAssembly.packStore,
    packData: laneAssembly.packData,
    packSettings: laneAssembly.packSettings,
    packSources: laneAssembly.packSources,
    packLaunchers: laneAssembly.packLaunchers,
    packEngines: laneAssembly.packEngines,
    readGithubIssue: laneAssembly.readGithubIssue,
    startPicks: createStartPicksStore({ filePath: path.join(glimmervoidHomeDir(), 'start-picks.json'), logger: console }),
    githubStore: laneAssembly.githubStore,
    serverBuild: dependencies.serverBuild,
    telemetry: dependencies.telemetry,
    getUsageSessions: () => usage.getSessionsMessage(),
    getUsageReport: () => usage.getCachedReport(),
    requestUsageReport: (args) => usage.requestReport(args),
    getPlanLimits: () => [usage.getPlanLimitsMessage('claude'), usage.getPlanLimitsMessage('codex'), usage.getPlanLimitsMessage('antigravity'), ...usage.getAccountPlanLimitsMessages()],
    getSessionMeters: () => usage.getSessionMeterMessages(),
    readTracePage: dependencies.readTracePage,
    sessionDocs: dependencies.sessionDocs,
    sessionDisplays: dependencies.sessionDisplays ?? null,
    secrets: dependencies.secrets,
    testSecretSource: dependencies.testSecretSource,
    githubConnection: dependencies.githubConnection,
    commitSigning: dependencies.commitSigning,
    hostReady: dependencies.hostReady,
    machines: dependencies.machines,
    whiteboards: dependencies.whiteboards,
    reviews: dependencies.reviews,
    verification: dependencies.verification,
    sessionReview: dependencies.sessionReview, director: dependencies.director ?? null,
    agentAccounts: dependencies.agentAccounts,
    remoteSetup: dependencies.remoteSetup,
    mintPhonePairingLink: dependencies.mintPhonePairingLink,
  });

  attachLaneSnapshotOnConnect(onControlConnection, logger, 'session-docs', () => dependencies.sessionDocs);
  attachLaneSnapshotOnConnect(onControlConnection, logger, 'session-displays', () => dependencies.sessionDisplays ?? null);
  attachLaneSnapshotOnConnect(onControlConnection, logger, 'secret-requests', () => ({ snapshotMessage: () => ({ type: 'secret-requests-snapshot', requests: dependencies.secrets.requestsSnapshot() }) }));
  attachLaneSnapshotOnConnect(onControlConnection, logger, 'secret-approvals', () => ({ snapshotMessage: () => dependencies.secrets.approvalsMessage() }));
  attachLaneSnapshotOnConnect(onControlConnection, logger, 'whiteboards', () => dependencies.whiteboards);

  return { cloneJobs: controlHandlers.cloneJobs, removeExitedSession: controlHandlers.removeExitedSession };
}

export { createBackendControl };
