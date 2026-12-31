import type { SessionDisplays } from './session/session-displays.ts';
import type { StartPicksStore } from './start-picks-store.ts';
import type { ReadGithubIssue } from './github/github-issue-reader.ts';
import type { PackSources } from './packs/pack-sources.ts';
import type fs from 'node:fs';
import type { z } from 'zod';
import type { WebPush } from './web-push/web-push.ts';
import type { PhoneAlerts } from '../notifications/phone-alerts.ts';
import type { WebSocket } from 'ws';
import { ClientMessage, configIssueMessage, type ClientMessageOf, type ServerMessageOf } from '../shared/contracts/index.ts';
import type { PacksStatus } from '../shared/contracts/control/pack-messages.ts';
import type { PackData } from './packs/pack-data.ts';
import type { PackEngines } from './packs/pack-engine.ts';
import type { PackSettingsStore } from './packs/pack-settings.ts';
import type { PackLaunchers } from './packs/launchers.ts';
import type { GithubPrsFrame } from '../shared/contracts/github-prs.ts';
import type { PrFlowsWiring } from './github/pr-flows-wiring.ts';
import type { UpdateJournal } from '../shared/contracts/update-journal.ts';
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
import type { StarHintWiring } from './star-hint-wiring.ts';
import type { UpdateApplyOutcome } from './update-apply.ts';
import type { SessionDocsPort } from './session/session-docs-wiring.ts';
import type { WhiteboardPort } from './whiteboard/whiteboard-wiring.ts';
import type { ReviewPort } from './review/review-wiring.ts';
import type { TracePage, TracePageRequest } from './trace-wiring.ts';
import type { Telemetry } from './telemetry.ts';
import type { AgentAccounts } from './agent-login/agent-accounts.ts';
import type { PhonePairingOutcome } from './remote-auth.ts';
import type { RemoteSetupAgent, RemoteSetupOutcome } from './remote-setup-wiring.ts';
import { createControlContext } from './control/control-context.ts';
import { mergeHandlerGroups, validationErrorReply } from './control/core/control-dispatch-core.ts';
import type { SecretsBroker } from './secrets/secrets-broker.ts';
import type { SecretSourceTestResult } from '../shared/contracts/secrets.ts';
import type { GithubConnection, GithubConnectionAction } from '../shared/contracts/watcher-link.ts';
import type { CommitSigning } from './commit-signing.ts';
import type { HostReadyReader } from './ready-host.ts';
import { createGithubHandlers } from './control/handlers/github-handlers.ts';
import { createInspectHandlers } from './control/handlers/inspect-handlers.ts';
import { createDirectorHandlers } from './control/handlers/director-handlers.ts';
import type { DirectorWiring } from './director/director-wiring.ts';
import { createLaneHandlers } from './control/handlers/lane-handlers.ts';
import { createPushHandlers } from './control/handlers/push-handlers.ts';
import { createRadarHandlers } from './control/handlers/radar-handlers.ts';
import { createServerHandlers } from './control/handlers/server-handlers.ts';
import type { MachineWiring } from './machines/machine-wiring.ts';
import { createSessionHandlers } from './control/handlers/session-handlers.ts';
import type { WakeView } from '../shared/contracts/wakes.ts';
import type { createCloneJobs } from './repository-clone.ts';
import { createSettingsHandlers } from './control/handlers/settings-handlers.ts';
import { createWhiteboardHandlers } from './control/handlers/whiteboard-handlers.ts';
import { createReviewHandlers } from './control/handlers/review-handlers.ts';
import type { VerificationWiring } from './verification/verification-wiring.ts';
import type { SessionReviewWiring } from './review/session-review-wiring.ts';
import { createWorktreeHandlers } from './control/handlers/worktree-handlers.ts';

type ControlRequest = ClientMessage;

interface RadarLaneStatus {
  projects?: unknown;
  [key: string]: unknown;
}

interface RadarFixControl {
  pendingFixFor: (id: string) => { record: radarLaneCore.InvestigationRecord; fix: radarLaneCore.PendingFix } | null;
  settlePendingFix: (id: string, options: { releaseBranch: boolean }) => Promise<{ ok: boolean; error?: string }>;
}

interface MyPrMergeControl {
  mergePr(request: MyPrMergeRequest): Promise<Omit<MyPrMergeResult, 'key'>>;
  setKeepMergeable?: (request: MyPrKeepMergeableRequest) => Promise<Omit<MyPrKeepMergeableResult, 'key'>>;
  setMergeWhenReady?: (request: MyPrMergeWhenReadyRequest) => Promise<Omit<MyPrMergeWhenReadyResult, 'key'>>;
}

interface SessionWakesControl {
  pendingWakesBySession(): { sessionId: string; wakes: WakeView[] }[];
  cancelForOperator(sessionId: string, wakeId: string): Promise<string | null>;
  scheduleAtLimitReset(session: Session, fireAt: number, text: string): Promise<string | null>;
}

type CloneJobs = ReturnType<typeof createCloneJobs>;

interface ControlHandlerDeps {
  cloneJobs?: CloneJobs | null;
  sessions: Map<string, Session>;
  agentSessions?: Map<string, Session>;
  listAllSessions: () => Session[];
  verification?: Pick<VerificationWiring, 'shownRun'> | null;
  sessionReview?: Pick<SessionReviewWiring, 'latest' | 'latestHandback' | 'conflictError' | 'run' | 'deliverFindings'> | null;
  markChildWorktreeDiscard?: ((childId: string) => void) | null;
  sessionWakes?: SessionWakesControl | null;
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
  getMyPrsStatus?: (() => MyPrsSnapshot | null) | null;
  githubStore?: { snapshotMessage: () => GithubPrsFrame } | null;
  myPrs?: MyPrMergeControl | null;
  prFlows?: Pick<PrFlowsWiring, 'dispose' | 'undo' | 'saveRule' | 'approve' | 'statusFrame' | 'runPrAction'> | null;
  packs?: { statusFrame: () => PacksStatus; approve: (fingerprint: string) => Promise<{ ok: true } | { ok: false; error: string }>; dismissRequest: (packName: string) => void } | null;
  packLaunchers?: Pick<PackLaunchers, 'launchRequest' | 'panelSessionRequest' | 'panelMaySend' | 'attachSessionStarter'> | null;
  packData?: PackData | null;
  packEngines?: Pick<PackEngines, 'panelAction' | 'panelSeen' | 'settingsChanged'> | null;
  packSettings?: PackSettingsStore | null;
  packSources?: Pick<PackSources, 'add' | 'update' | 'remove' | 'setPackEnabled' | 'removeHandPlacedFolder' | 'details'> | null;
  readGithubIssue?: ReadGithubIssue | null;
  startPicks?: StartPicksStore | null;
  serverBuild?: () => string | null;
  getUsageSessions?: (() => unknown) | null;
  getUsageReport?: (() => unknown) | null;
  requestUsageReport?: ((args: { days?: number; force?: boolean; requestId?: string | null }) => Promise<unknown>) | null;
  getPlanLimits?: (() => readonly unknown[]) | null;
  getSessionMeters?: (() => readonly unknown[]) | null;
  controlReplayLog?: ReplayLog | null;
  telegramDelivery?: TelegramDeliveryControl | null;
  webPush?: WebPush | null;
  phoneAlerts?: Pick<PhoneAlerts, 'retryRefused'> | null;
  conversationFs?: typeof fs;
  conversationGit?: (args: string[], cwd: string) => Promise<string>;
  conversationProjectsDir?: string;
  readTracePage?: ((glimmervoidSessionId: string, request: TracePageRequest) => Promise<TracePage>) | null;
  sessionDocs?: SessionDocsPort | null;
  sessionDisplays?: Pick<SessionDisplays, 'close' | 'reopen' | 'hasShownPage' | 'answerChoice' | 'checkItem' | 'submitElement'> | null;
  secrets?: Pick<SecretsBroker, 'isAsking' | 'decide' | 'revoke' | 'removeAgeFileName' | 'updateAgeFileValue'> | null;
  testSecretSource?: ((lookIn: string) => Promise<SecretSourceTestResult>) | null;
  githubConnection?: ((action: GithubConnectionAction) => Promise<GithubConnection | null>) | null;
  commitSigning?: Pick<CommitSigning, 'act'> | null;
  hostReady?: HostReadyReader | null;
  whiteboards?: Pick<WhiteboardPort, 'handleOperator' | 'tiles' | 'readPlanBoard' | 'putWithoutReadCheck'> | null;
  reviews?: Pick<ReviewPort, 'read' | 'markViewed' | 'sendComment' | 'resolve'> | null;
  telemetry?: (Pick<Telemetry, 'captureException' | 'captureClientError'> & Partial<Pick<Telemetry, 'capture' | 'requestDataDeletion'>>) | null;
  agentAccounts?: Pick<AgentAccounts, 'add' | 'cancel' | 'list' | 'refresh' | 'remove' | 'rename' | 'setDefault' | 'setLaneAccount' | 'signIn' | 'signInRefusal' | 'submitCode'> | null;
  remoteSetup?: { start: (agent: RemoteSetupAgent, machineId?: string) => Promise<RemoteSetupOutcome> } | null;
  mintPhonePairingLink?: (() => Promise<PhonePairingOutcome>) | null;
  starHint?: Pick<StarHintWiring, 'settleStar' | 'pendingHintMessages'> | null;
  machines?: Pick<MachineWiring, 'snapshotMessage' | 'framePathFor' | 'wakeMachine'> | null;
  director?: Pick<DirectorWiring, 'getSnapshot' | 'decideProposal' | 'scanLessons' | 'mutateLesson' | 'resetSession'> | null;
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
const MAX_UNKNOWN_TYPE_LOG_CHARS = 64;
const MAX_UNSUPPORTED_REQUEST_ID_CHARS = 128;
const KNOWN_CLIENT_MESSAGE_TYPES: ReadonlySet<unknown> = new Set(ClientMessage.options.map((option) => option.shape.type.value));

function parseClientFrame(
  raw: Buffer,
  merged: ReturnType<typeof mergeHandlerGroups>,
  ws: ControlSocket,
): { frame: Record<string, unknown> | null; request: ControlRequest } | null {
  let frame: Record<string, unknown> | null = null;
  try {
    frame = JSON.parse(raw.toString('utf8'));
  } catch {
    console.warn('[control] Dropped malformed JSON message');
    return null;
  }
  const rawType = typeof frame?.type === 'string' ? frame.type : '';
  if (rawType !== '' && !KNOWN_CLIENT_MESSAGE_TYPES.has(rawType)) {
    console.warn(`[control] Ignored unknown client message type=${JSON.stringify(rawType.slice(0, MAX_UNKNOWN_TYPE_LOG_CHARS))}`);
    if (typeof frame?.requestId === 'string' && frame.requestId.length > 0 && frame.requestId.length <= MAX_UNSUPPORTED_REQUEST_ID_CHARS) {
      ws.send(JSON.stringify({
        type: 'error',
        requestId: frame.requestId,
        scope: 'unsupported',
        message: 'This machine runs an older Glimmervoid that does not support this action yet.',
      }));
    }
    return null;
  }
  const parsedMessage = ClientMessage.safeParse(frame);
  if (!parsedMessage.success) {
    const message = configIssueMessage(parsedMessage.error);
    console.warn(`[control] Dropped invalid client message ${describeDroppedClientMessage(frame, parsedMessage.error)}`);
    const reply = validationErrorReply(merged, frame, message);
    if (reply) {
      const stampedReply = Object.hasOwn(MUTATION_COLLECTIONS, rawType) && !('appliedSeq' in reply)
        ? { ...reply, appliedSeq: lastSentSeqOf(ws) }
        : reply;
      ws.send(JSON.stringify(stampedReply));
    }
    return null;
  }
  return { frame, request: parsedMessage.data };
}

function assembleControlHandlers(context: ReturnType<typeof createControlContext>, deps: ControlHandlerDeps) {
  const settings = createSettingsHandlers(context, deps);
  const sharedDeps: ControlHandlerDeps = { ...deps, cloneJobs: deps.cloneJobs ?? settings.cloneJobs };
  const session = createSessionHandlers(context, sharedDeps);
  const github = createGithubHandlers(context, sharedDeps);
  const merged = mergeHandlerGroups([
    createServerHandlers(context, sharedDeps),
    createRadarHandlers(context, sharedDeps),
    github,
    { handlers: {}, connectFrames: github.lateConnectFrames },
    createLaneHandlers(context, sharedDeps),
    session,
    createWorktreeHandlers(context, sharedDeps),
    settings,
    createPushHandlers(context, sharedDeps),
    createWhiteboardHandlers(context, sharedDeps),
    createReviewHandlers(context, sharedDeps),
    createInspectHandlers(context, sharedDeps),
    createDirectorHandlers(context, sharedDeps),
  ]);
  return { merged, session, cloneJobs: settings.cloneJobs };
}

function registerControlHandlers(onControlConnection: (handleConnection: ControlConnectionHandler) => void, deps: ControlHandlerDeps) {
  const { serverBuild = () => null, controlReplayLog = null } = deps;
  const seqLog = controlReplayLog ?? createReplayLog({ now: clock.nowMs });
  const replyLedger = createReplyLedger({ monotonicNowMs: () => performance.now(), keepMs: REPLY_LEDGER_KEEP_MS, maxEntries: REPLY_LEDGER_MAX_ENTRIES });
  const context = createControlContext(deps, replyLedger.answeringSocketOf);
  const { merged, session, cloneJobs } = assembleControlHandlers(context, deps);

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
      const parsed = parseClientFrame(raw, merged, ws);
      if (parsed === null) return;
      const { frame: msg, request } = parsed;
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

  return { buildSnapshot, cloneJobs, removeExitedSession: session.removeExitedSession };
}

export {
  registerControlHandlers,
};
export type { CloneJobs, ControlHandlerDeps, SessionWakesControl, MyPrMergeControl, RadarFixControl };
