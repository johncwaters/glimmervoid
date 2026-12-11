import type { StartPicksStore } from './start-picks-store.ts';
import type { GithubAppGrants } from './lanes/core/lane-permissions-core.ts';
import type { ReadGithubIssue } from './github/github-issue-reader.ts';
import type { PackSources } from './packs/pack-sources.ts';
import type fs from 'node:fs';
import type { z } from 'zod';
import type { WebSocket } from 'ws';
import { ClientMessage, configIssueMessage, type ClientMessageOf, type ServerMessageOf } from '../shared/contracts/index.ts';
import type { PacksStatus } from '../shared/contracts/control/pack-messages.ts';
import type { PackData } from './packs/pack-data.ts';
import type { PackSettingsStore } from './packs/pack-settings.ts';
import type { PackLaunchers } from './packs/launchers.ts';
import type { GithubPollingRefreshResult, GithubPrsFreshness } from '../shared/contracts/github-polling.ts';
import type { GithubPrsFrame } from '../shared/contracts/github-prs.ts';
import type { PrFlowsWiring } from './github/pr-flows-wiring.ts';
import type { UpdateJournal } from '../shared/contracts/update-journal.ts';
import type { TeamReviewActionRequest, TeamReviewActionResult, TeamReviewStatus } from '../shared/contracts/team-review.ts';
import type { CommunityActionRequest, CommunityActionResult } from '../shared/contracts/community.ts';
import type { MyPrKeepMergeableRequest, MyPrKeepMergeableResult, MyPrMergeRequest, MyPrMergeResult, MyPrMergeWhenReadyRequest, MyPrMergeWhenReadyResult, MyPrsSnapshot } from '../shared/contracts/my-prs.ts';
import { errorMessage } from '../shared/text.ts';
import type { Session } from '../session/sessions.ts';
import type { TerminalColors } from '../session/core/terminal-color-query.ts';
import type { ControlConnectionHandler, ControlSocket, FlushedControlBroadcast } from './backend/backend-websockets.ts';
import type { UpdateStatus } from './backend/backend-update.ts';
import type { ConfigStore, GlimmervoidConfig, ProjectEntry } from './config-store.ts';
import { createReplayLog } from './core/control-replay-core.ts';
import type { ControlMessageRecord, ReplayLog } from './core/control-replay-core.ts';
import { attachControlSeq, lastSentSeqOf } from './control/control-seq.ts';
import { CLIENT_MESSAGE_CLASS, MUTATION_COLLECTIONS, type CollectionName } from '../shared/contracts/control/message-classes.ts';
import type { TelegramDeliveryControl } from './core/telegram-delivery-core.ts';
import { normalizeClientTrust } from './core/request-trust.ts';
import { createReplyLedger } from './control/reply-ledger.ts';
import { FORGOTTEN_RESEND_SCOPE, ResentRequest } from '../shared/contracts/control/control-fields.ts';
import { clock } from '../shared/clock.ts';
import type * as radarLaneCore from './radar/core/radar-lane-core.ts';
import type { PrSessionCheckout } from './github/team-review-wiring.ts';
import type { GithubLaneStore } from './github/github-store-wiring.ts';
import type { StarHintWiring } from './star-hint-wiring.ts';
import type { UpdateApplyOutcome } from './update-apply.ts';
import type { SessionDocsPort } from './session/session-docs-wiring.ts';
import type { WhiteboardPort } from './whiteboard/whiteboard-wiring.ts';
import type { Director } from './board-session/director.ts';
import type { StudioGuideStore } from './board-session/studio-guide-store.ts';
import type { ReviewPort } from './review/review-wiring.ts';
import type { TracePage, TracePageRequest } from './trace-wiring.ts';
import type { ChangeMapService } from './change-map/change-map-wiring.ts';
import type { Telemetry } from './telemetry.ts';
import type { AgentAccounts } from './agent-login/agent-accounts.ts';
import type { RemoteSetupAgent, RemoteSetupOutcome } from './remote-setup-wiring.ts';
import { createControlContext } from './control/control-context.ts';
import { mergeHandlerGroups, validationErrorReply } from './control/core/control-dispatch-core.ts';
import type { SecretsBroker } from './secrets/secrets-broker.ts';
import type { SecretSourceTestResult } from '../shared/contracts/secrets.ts';
import type { GithubConnection, GithubConnectionAction } from '../shared/contracts/watcher-link.ts';
import type { CommitSigning } from './commit-signing.ts';
import type { HostReadyReader } from './ready-host.ts';
import { createCommunityHandlers } from './control/handlers/community-handlers.ts';
import { createGithubHandlers } from './control/handlers/github-handlers.ts';
import { createInspectHandlers } from './control/handlers/inspect-handlers.ts';
import { createLaneHandlers } from './control/handlers/lane-handlers.ts';
import { createRaceHandlers } from './control/handlers/race-handlers.ts';
import type { RaceWiring } from './race/race-wiring.ts';
import { createWargamesHandlers } from './control/handlers/wargames-handlers.ts';
import type { WargamesRunner } from './wargames/wargames-runner.ts';
import { createRadarHandlers } from './control/handlers/radar-handlers.ts';
import { createServerHandlers } from './control/handlers/server-handlers.ts';
import { createSessionHandlers } from './control/handlers/session-handlers.ts';
import type { WakeView } from '../shared/contracts/wakes.ts';
import { createSettingsHandlers } from './control/handlers/settings-handlers.ts';
import { createWhiteboardHandlers } from './control/handlers/whiteboard-handlers.ts';
import type { CodemapService } from './codemap/codemap-wiring.ts';
import type { StudioReposStore } from './board-session/studio-repos-store.ts';
import type { BoardAsks } from './whiteboard/board-ask.ts';
import { createBoardSessionHandlers } from './control/handlers/board-session-handlers.ts';
import { createBranchWiring } from './board-session/branch-wiring.ts';
import { createReviewHandlers } from './control/handlers/review-handlers.ts';
import type { VerificationWiring } from './verification/verification-wiring.ts';
import type { SessionReviewWiring } from './review/session-review-wiring.ts';
import { createWorktreeHandlers } from './control/handlers/worktree-handlers.ts';

type ControlRequest = ClientMessage;

interface RadarLaneStatus {
  projects?: unknown;
  [key: string]: unknown;
}

type TeamReviewActionOutcome = Omit<TeamReviewActionResult, 'key'>;

interface RadarFixControl {
  pendingFixFor: (id: string) => { record: radarLaneCore.InvestigationRecord; fix: radarLaneCore.PendingFix } | null;
  settlePendingFix: (id: string, options: { releaseBranch: boolean }) => Promise<{ ok: boolean; error?: string }>;
}

interface CommunityActionControl {
  submitAction(request: CommunityActionRequest): Promise<Omit<CommunityActionResult, 'key'>>;
  sessionPromptFor(key: string): { ok: true; title: string; prompt: string } | { ok: false; error: string };
}

interface TeamReviewActionControl {
  refresh?: () => Promise<GithubPollingRefreshResult>;
  isRunning(): boolean;
  submitAction(request: TeamReviewActionRequest): Promise<TeamReviewActionOutcome>;
  refreshThreads?(key: string): Promise<void>;
  preparePrSession?(key: string): Promise<PrSessionCheckout>;
}

interface MyPrMergeControl {
  refresh?: () => Promise<GithubPollingRefreshResult>;
  mergePr(request: MyPrMergeRequest): Promise<Omit<MyPrMergeResult, 'key'>>;
  setKeepMergeable?: (request: MyPrKeepMergeableRequest) => Promise<Omit<MyPrKeepMergeableResult, 'key'>>;
  setMergeWhenReady?: (request: MyPrMergeWhenReadyRequest) => Promise<Omit<MyPrMergeWhenReadyResult, 'key'>>;
}

interface SessionWakesControl {
  pendingWakesBySession(): { sessionId: string; wakes: WakeView[] }[];
  cancelForOperator(sessionId: string, wakeId: string): Promise<string | null>;
  scheduleAtLimitReset(session: Session, fireAt: number, text: string): Promise<string | null>;
}

interface ControlHandlerDeps {
  sessions: Map<string, Session>;
  agentSessions?: Map<string, Session>;
  changeMaps: ChangeMapService;
  verification?: Pick<VerificationWiring, 'latestRun'> | null;
  sessionReview?: Pick<SessionReviewWiring, 'latest' | 'run'> | null;
  markChildWorktreeDiscard?: ((childId: string) => void) | null;
  sessionWakes?: SessionWakesControl | null;
  githubAppGrants?: GithubAppGrants;
  githubUserCredential?: () => Promise<{ token: string } | null>;

  makeSession?: (project: ProjectEntry, config: GlimmervoidConfig) => Session;
  wireSessionEvents?: (session: Session) => void;
  config: GlimmervoidConfig;
  configStore: ConfigStore;
  broadcastControl: (message: ControlMessageRecord) => void;
  broadcastControlFlushed: FlushedControlBroadcast;
  flushCollection?: (collection: CollectionName) => void;
  generateProjectId: () => string;
  applyConfigReload: (config: GlimmervoidConfig) => void;
  applySettingsReload: (config: GlimmervoidConfig) => void;
  requestShutdown?: (() => unknown) | null;
  requestRestart?: (() => unknown) | null;
  acknowledgeSeenAlert?: ((sessionId: string) => void) | null;
  setTerminalColors?: ((colors: TerminalColors) => void) | null;
  buildHealthSnapshot?: (() => unknown) | null;
  getUpdateStatus?: (() => UpdateStatus | null) | null;
  getUpdateJournal?: (() => UpdateJournal | null) | null;
  getPostTurnLeftoversNotice?: (() => ServerMessageOf<'post-turn-leftovers'> | null) | null;
  recheckPostTurnLeftovers?: (() => void) | null;
  checkNow?: (() => Promise<UpdateStatus>) | null;
  applyUpdate?: (() => Promise<UpdateApplyOutcome>) | null;
  noteRestartRequested?: (() => void) | null;
  getRadarStatus?: (() => RadarLaneStatus | null) | null;
  posthogReportsDir?: string | null;
  posthogSetIssueStatus?: ((args: { projectId: string; issueId: string; action: string }) => Promise<Record<string, unknown>>) | null;
  radarArchiveInvestigation?: ((args: { id: string }) => Promise<Record<string, unknown>>) | null;
  radarFixes?: RadarFixControl | null;
  getTeamReviewStatus?: (() => TeamReviewStatus | null) | null;
  getCommunityStatus?: (() => Record<string, unknown> | null) | null;
  community?: CommunityActionControl | null;
  getMyPrsStatus?: (() => MyPrsSnapshot | null) | null;
  githubStore?: { snapshotMessage: () => GithubPrsFrame; getFreshness: () => GithubPrsFreshness } | null;
  teamReview?: TeamReviewActionControl | null;
  myPrs?: MyPrMergeControl | null;
  prFlows?: Pick<PrFlowsWiring, 'dispose' | 'undo' | 'saveRule' | 'approve' | 'statusFrame' | 'runPrAction'> | null;
  packs?: { statusFrame: () => PacksStatus; approve: (fingerprint: string) => Promise<{ ok: true } | { ok: false; error: string }>; dismissRequest: (packName: string) => void } | null;
  packLaunchers?: Pick<PackLaunchers, 'launchRequest' | 'panelSessionRequest' | 'panelMaySend' | 'attachSessionStarter'> | null;
  packData?: PackData | null;
  packSettings?: PackSettingsStore | null;
  packSources?: Pick<PackSources, 'add' | 'update' | 'remove' | 'setPackEnabled' | 'removeHandPlacedFolder'> | null;
  races?: Pick<RaceWiring, 'start' | 'status' | 'historyFrame' | 'judge' | 'pickWinner' | 'contestantDiffText' | 'listCases' | 'mineCases'> | null;
  wargames?: Pick<WargamesRunner, 'startMatch' | 'seatSessionEnded' | 'abortMatch' | 'watchMatch' | 'unwatchMatch' | 'removeWatcher' | 'statusFrame' | 'historyFrame'> | null;
  requestViewer?: GithubLaneStore['requestViewer'];
  readGithubIssue?: ReadGithubIssue | null;
  startPicks?: StartPicksStore | null;
  requestViewerTeams?: GithubLaneStore['requestViewerTeams'];
  serverBuild?: () => string | null;
  getUsageSessions?: (() => unknown) | null;
  getUsageReport?: (() => unknown) | null;
  requestUsageReport?: ((args: { days?: number; force?: boolean; requestId?: string | null }) => Promise<unknown>) | null;
  getPlanLimits?: (() => readonly unknown[]) | null;
  getSessionMeters?: (() => readonly unknown[]) | null;
  controlReplayLog?: ReplayLog | null;
  telegramDelivery?: TelegramDeliveryControl | null;
  conversationFs?: typeof fs;
  conversationGit?: (args: string[], cwd: string) => Promise<string>;
  conversationProjectsDir?: string;
  readTracePage?: ((glimmervoidSessionId: string, request: TracePageRequest) => Promise<TracePage>) | null;
  sessionDocs?: SessionDocsPort | null;
  sessionDisplays?: { close: (sessionId: string, shownAt: number) => void } | null;
  secrets?: Pick<SecretsBroker, 'decide' | 'revoke' | 'removeAgeFileName' | 'updateAgeFileValue'> | null;
  testSecretSource?: ((lookIn: string) => Promise<SecretSourceTestResult>) | null;
  githubConnection?: ((action: GithubConnectionAction) => Promise<GithubConnection | null>) | null;
  commitSigning?: Pick<CommitSigning, 'act'> | null;
  hostReady?: HostReadyReader | null;
  whiteboards?: Pick<WhiteboardPort, 'handleOperator' | 'tiles' | 'readPlanBoard' | 'putWithoutReadCheck'> | null;
  director?: Pick<Director, 'verdictsOf' | 'answerProgress' | 'progressAnswersFor'> | null;
  studioGuide?: StudioGuideStore | null;
  noteStudioShown?: ((socket: ControlSocket, isShown: boolean) => void) | null;
  studioRepos?: Pick<StudioReposStore, 'repos' | 'setBranchAgent'> | null;
  codemap?: Pick<CodemapService, 'boxesOfSession' | 'boxRectsOf' | 'setFolderOpen' | 'branchTargetOf' | 'openArea' | 'repoOfBox' | 'listedRepos' | 'mapBoardIdOfRepo' | 'studioAreas' | 'boxesOfStudioPaths'> | null;
  boardAsks?: Pick<BoardAsks, 'answer' | 'openAsksOf'> | null;
  reviews?: Pick<ReviewPort, 'read' | 'markViewed' | 'sendComment' | 'resolve'> | null;
  telemetry?: (Pick<Telemetry, 'captureException' | 'captureClientError'> & Partial<Pick<Telemetry, 'capture' | 'requestDataDeletion'>>) | null;
  agentAccounts?: Pick<AgentAccounts, 'add' | 'cancel' | 'list' | 'refresh' | 'remove' | 'rename' | 'setDefault' | 'setLaneAccount' | 'signIn' | 'signInRefusal' | 'submitCode'> | null;
  remoteSetup?: { start: (agent: RemoteSetupAgent) => Promise<RemoteSetupOutcome> } | null;
  starHint?: Pick<StarHintWiring, 'settleStar' | 'pendingHintMessages'> | null;
}

function describeDroppedClientMessage(msg: Record<string, unknown> | null, error: z.ZodError): string {
  const receivedType = typeof msg?.type === 'string' ? JSON.stringify(msg.type.slice(0, 64)) : 'none';
  const [firstIssue] = error.issues;
  const isUnknownType = firstIssue?.code === 'invalid_union' && 'discriminator' in firstIssue && firstIssue.path.length === 1 && firstIssue.path[0] === 'type';
  return `type=${receivedType}: ${isUnknownType ? 'unknown message type' : configIssueMessage(error)}`;
}

function parseSinceParam(url: string | undefined): number | null {
  if (!url) return null;
  const qIndex = url.indexOf('?');
  if (qIndex === -1) return null;
  const raw = new URLSearchParams(url.slice(qIndex + 1)).get('since');
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

const SLOW_CONTROL_HANDLER_MS = 100;

function describeRequestFlags(request: object): string {
  const flags = Object.entries(request).filter(([, value]) => typeof value === 'boolean').map(([name, value]) => `${name}=${value}`);
  return flags.length > 0 ? ` (${flags.join(' ')})` : '';
}

const REPLY_LEDGER_KEEP_MS = 120_000;
const REPLY_LEDGER_MAX_ENTRIES = 512;

function registerControlHandlers(onControlConnection: (handleConnection: ControlConnectionHandler) => void, deps: ControlHandlerDeps) {
  const { serverBuild = () => null, controlReplayLog = null } = deps;
  const seqLog = controlReplayLog ?? createReplayLog();
  const replyLedger = createReplyLedger({ monotonicNowMs: () => performance.now(), keepMs: REPLY_LEDGER_KEEP_MS, maxEntries: REPLY_LEDGER_MAX_ENTRIES });
  const context = createControlContext(deps, replyLedger.answeringSocketOf);
  const session = createSessionHandlers(context, deps);
  const branches = createBranchWiring({
    findSession: (sessionId) => context.findSession({ id: sessionId }),
    listSessions: () => context.sessions.values(),
    listRepos: async () => deps.codemap ? deps.codemap.listedRepos() : [],
    repoOfBox: async (boxId) => deps.codemap ? deps.codemap.repoOfBox(boxId) : null,
    branchAgentOf: async (repoKey) => (await deps.studioRepos?.repos())?.find((listed) => listed.repoKey === repoKey)?.branchAgent ?? null,
    resolveTarget: async (repoDir, about) => deps.codemap ? deps.codemap.branchTargetOf(repoDir, about) : { ok: false, error: 'the code map is not running, so a branch has no box to work on' },
    createProjectSession: context.createProjectSession,
    boards: deps.whiteboards ?? null,
    mapBoardIdOfRepo: async (repoDir) => deps.codemap ? deps.codemap.mapBoardIdOfRepo(repoDir) : null,
    warn: (message) => console.warn(message),
  });
  const github = createGithubHandlers(context, deps);
  const race = createRaceHandlers(context, deps, { discardSession: session.discardSession });
  const wargames = createWargamesHandlers(context, deps, { discardSession: session.discardSession });
  const merged = mergeHandlerGroups([
    createServerHandlers(context, deps),
    createRadarHandlers(context, deps),
    github,
    createCommunityHandlers(context, deps),
    { handlers: {}, connectFrames: github.lateConnectFrames },
    createLaneHandlers(context, deps),
    race,
    wargames,
    session,
    createWorktreeHandlers(context, deps),
    createSettingsHandlers(context, deps),
    createWhiteboardHandlers(context, deps),
    createBoardSessionHandlers(context, deps, branches),
    createReviewHandlers(context, deps),
    createInspectHandlers(context, deps),
  ]);

  function buildSnapshot() {
    const list: unknown[] = [];
    for (const [, sess] of context.sessions) {
      list.push(sess.toSnapshot());
    }
    for (const [, sess] of context.agentSessions) {
      list.push(sess.toSnapshot());
    }

    return {
      type: 'snapshot', sessions: list, serverBuild: serverBuild(),
    };
  }

  function dispatchControlRequest<Type extends ClientMessage['type']>(request: { [Variant in ClientMessage['type']]: ClientMessageOf<Variant> }[Type], ws: ControlSocket) {
    const handler = merged.handlers[request.type];
    if (!handler) return undefined;
    const startedAtMs = performance.now();
    const handlerOutcome = handler(request, ws);
    const blockedMs = performance.now() - startedAtMs;
    if (blockedMs > SLOW_CONTROL_HANDLER_MS) console.warn(`[control] slow handler ${request.type} held the event loop ${Math.round(blockedMs)} ms${describeRequestFlags(request)}`);
    return handlerOutcome;
  }

  onControlConnection((socket: WebSocket, req) => {
    const ws = socket as ControlSocket;
    attachControlSeq(ws, seqLog);
    replyLedger.watch(ws);
    const connectedAtMs = clock.nowMs();
    const connectedAtMonotonicMs = performance.now();
    const connectedForMs = () => Math.max(performance.now() - connectedAtMonotonicMs, clock.nowMs() - connectedAtMs);

    const since = parseSinceParam(req?.url);
    const replay = controlReplayLog && since !== null ? controlReplayLog.entriesSince(since) : null;
    const handshakeCursor = replay && replay.entries.length > 0 && controlReplayLog && since !== null
      ? controlReplayLog.resolveSince(since)
      : null;
    const handshakeCursors: { sentSeq: number; cursor: number }[] = [];
    const sendHandshakeFrame = (frame: unknown, cursor: number | null) => {
      const seqBefore = lastSentSeqOf(ws);
      ws.send(JSON.stringify(frame));
      const seqAfter = lastSentSeqOf(ws);
      if (cursor !== null && seqAfter > seqBefore) {
        handshakeCursors.push({ sentSeq: seqAfter, cursor });
      }
    };

    sendHandshakeFrame(buildSnapshot(), handshakeCursor);
    sendHandshakeFrame({ type: 'client-trust', trust: normalizeClientTrust(ws.glimmervoidTrust) }, handshakeCursor);
    for (const step of merged.connectSteps) {
      for (const frame of step.connectFrames?.() ?? []) sendHandshakeFrame(frame, handshakeCursor);
      step.afterConnect?.();
    }

    if (replay) {
      for (const entry of replay.entries) sendHandshakeFrame(entry, entry.seq);
      if (replay.evicted) console.log(`[control] replay cursor since=${since} is stale; some transient broadcasts were dropped`);
    }
    if (handshakeCursors.length > 0 && controlReplayLog) {
      controlReplayLog.recordHandshakeCursors(handshakeCursors);
    }

    ws.on('message', (raw) => {
      let msg: Record<string, unknown> | null = null;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        console.warn('[control] Dropped malformed JSON message');
        return;
      }

      const parsedMessage = ClientMessage.safeParse(msg);
      if (!parsedMessage.success) {
        const message = configIssueMessage(parsedMessage.error);
        console.warn(`[control] Dropped invalid client message ${describeDroppedClientMessage(msg, parsedMessage.error)}`);
        const reply = validationErrorReply(merged, msg, message);
        if (reply) {
          const requestType = typeof msg?.type === 'string' ? msg.type : '';
          const stampedReply = Object.hasOwn(MUTATION_COLLECTIONS, requestType) && !('appliedSeq' in reply)
            ? { ...reply, appliedSeq: lastSentSeqOf(ws) }
            : reply;
          ws.send(JSON.stringify(stampedReply));
        }
        return;
      }
      const request: ControlRequest = parsedMessage.data;
      if (!Object.hasOwn(merged.handlers, request.type)) return;
      const ledgerRequestId = typeof request.requestId === 'string' && request.requestId.length > 0 ? request.requestId : null;
      if (ledgerRequestId !== null) {
        const resentRequest = ResentRequest.safeParse(msg);
        const admission = replyLedger.admit(ledgerRequestId, ws, {
          canRunTwice: CLIENT_MESSAGE_CLASS[request.type] === 'read' || request.type === 'ping',
          madeAgoMs: resentRequest.success ? (resentRequest.data.madeAgoMs ?? Number.POSITIVE_INFINITY) + connectedForMs() : null,
        });
        if (admission === 'forgotten') ws.send(JSON.stringify({ type: 'error', requestId: ledgerRequestId, scope: FORGOTTEN_RESEND_SCOPE, message: 'The server no longer knows whether this request ran.' }));
        if (admission !== 'run') return;
      }
      const result = dispatchControlRequest(request, ws);
      if (!(result instanceof Promise)) {
        if (ledgerRequestId !== null) replyLedger.noteHandlerReturned(ledgerRequestId);
        return undefined;
      }
      return result.then(() => {
        if (ledgerRequestId !== null) replyLedger.noteHandlerReturned(ledgerRequestId);
      }, (err: unknown) => {
        if (ledgerRequestId !== null) replyLedger.release(ledgerRequestId);
        console.warn(`[control] ${request.type} handler failed: ${errorMessage(err)}`);
        deps.telemetry?.captureException(err, { handled: true });
      });
    });
  });

  return { buildSnapshot, removeExitedSession: session.removeExitedSession, closeSession: session.closeSession, raceLauncher: race.launcher, wargamesLauncher: wargames.launcher, branches };
}

export {
  registerControlHandlers,
};
export type { CommunityActionControl, ControlHandlerDeps, SessionWakesControl, MyPrMergeControl, RadarFixControl, TeamReviewActionControl };
