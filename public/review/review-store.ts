import { clock } from '#shared/clock.ts';
import { CHANGES_POLL_INTERVAL_MS } from '#shared/contracts/control-messages.ts';
import { ReviewState } from '#shared/contracts/review-state.ts';
import type { VerificationRun } from '#shared/contracts/verification.ts';
import type { SessionReviewAgent, SessionReviewResult } from '#shared/contracts/session-review.ts';
import { STATES } from '#shared/states.ts';
import type { SessionState } from '#shared/states.ts';
import { sendControlMsg, sendControlRequest, sendToOpenServer, serverOfSession } from '../control-ws.ts';
import { requestResolvableAgents } from '../dialogs.ts';
import type { ServerKey } from '../server-url.ts';
import { definePersisted } from '../state/persist.ts';
import runSessionReviewAction from '../state/actions/run-session-review.ts';
import { agentAccountStatuses, watchAgentAccounts } from '../state/collections/agent-accounts.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { watchCollection } from '../state/define-collection.ts';
import { onSessionReviewResult, sessionReviewResultOf } from '../state/collections/session-review.ts';
import { onVerificationRun, verificationRunOf } from '../state/collections/verification.ts';
import { subscribeUsage, usageSnapshot } from '../usage/usage-store.ts';
import type { PlanLimitsVendor } from '../usage/usage-store-core.ts';
import { sessionIdOf, sessionUIs } from '../session-card/card-registry.ts';
import { shouldDropDiffCache } from './diff-core.ts';
import type { SessionDiffPayload } from './review-copy-core.ts';
import type { DiffFileContents } from './diff-view.ts';
import {
  REVIEW_OFFER_AGENTS,
  REVIEW_OFFER_DISMISS_COOLDOWN_MS,
  computeReviewOffer,
  isVendorPlanLimited,
  parseDismissalMap,
} from './review-offer-core.ts';
import type { ReviewOffer, ReviewOfferCandidate, ReviewOfferDismissalMap } from './review-offer-core.ts';
import type { DiffLayout, ReaderFile, ReviewView } from './review-reader-core.ts';
import { readerFilesOf, reviewErrorText, reviewViewOf } from './review-reader-core.ts';
import { getSelectedId, onSelectionChange, setSelectedId } from './selection.ts';

export interface SessionReview extends ReviewView {
  sessionId: string;
  files: ReaderFile[];
  commits: SessionDiffPayload['commits'];
  diffError: string | null;
  isWorkspace: boolean;
  reviewState: ReviewState | null;
  verification: VerificationRun | null;
  reviewerResult: SessionReviewResult | null;
  reviewOffer: ReviewOffer | null;
}

const statusById = new Map<string, string>();
const reasonById = new Map<string, string | null>();
const diffById = new Map<string, SessionDiffPayload | null>();
const diffErrorById = new Map<string, string>();
const reviewStateById = new Map<string, ReviewState>();
const filesByPayload = new WeakMap<SessionDiffPayload, ReaderFile[]>();
const listeners = new Set<(sessionId: string) => void>();
const onScreenSurfaces = new Set<Element>();
let watchedSessionId: string | null = null;
let watchedServer: ServerKey | null = null;
let watchRenewTimer: ReturnType<typeof setInterval> | null = null;
let surfaceObserver: IntersectionObserver | null = null;

export function onReviewChange(listener: (sessionId: string) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function announce(sessionId: string) {
  for (const listener of listeners) listener(sessionId);
}

function filesOf(payload: SessionDiffPayload | null | undefined): ReaderFile[] {
  if (!payload) return [];
  const cached = filesByPayload.get(payload);
  if (cached) return cached;
  const files = readerFilesOf(payload);
  filesByPayload.set(payload, files);
  return files;
}

function isWorkspaceSession(sessionId: string) {
  return sessionUIs.get(sessionId)?.card.dataset.workspace !== undefined;
}

const VENDOR_BY_REVIEW_AGENT: Readonly<Record<SessionReviewAgent, PlanLimitsVendor>> = Object.freeze({
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
});
const activeWorkMsBySession = new Map<string, number>();
const workingSinceBySession = new Map<string, number>();
const lastObservedStateBySession = new Map<string, SessionState>();
const lastObservedLimitBySession = new Map<string, string>();
const installedReviewAgentsByServer = new Map<ServerKey, ReadonlySet<SessionReviewAgent>>();
const installedAgentsInFlightByServer = new Map<ServerKey, Promise<void>>();

const DISMISSAL_MAP_SCHEMA = {
  safeParse: (value: unknown): { success: true; data: ReviewOfferDismissalMap } => ({ success: true, data: parseDismissalMap(value) }),
  parse: (value: unknown): ReviewOfferDismissalMap => parseDismissalMap(value),
};

const reviewOfferDismissalsPref = definePersisted<ReviewOfferDismissalMap>({
  key: 'glimmervoid-review-offer-dismissals',
  schema: DISMISSAL_MAP_SCHEMA,
  fallback: {},
});

function announceSelectedOfferChange(): void {
  const selectedId = getSelectedId();
  if (selectedId) announce(selectedId);
}

function ensureInstalledAgentsLoaded(server: ServerKey): void {
  if (installedReviewAgentsByServer.has(server) || installedAgentsInFlightByServer.has(server)) return;
  const pending = requestResolvableAgents(server)
    .then((agents) => {
      if (agents === null) return;
      const available = new Set<SessionReviewAgent>();
      for (const agent of agents) {
        if (REVIEW_OFFER_AGENTS.includes(agent.id as SessionReviewAgent)) available.add(agent.id as SessionReviewAgent);
      }
      installedReviewAgentsByServer.set(server, available);
      announceSelectedOfferChange();
    })
    .catch((error: unknown) => { console.warn(`[review-offer] list-agents failed: ${reviewErrorText(error)}`); })
    .finally(() => { installedAgentsInFlightByServer.delete(server); });
  installedAgentsInFlightByServer.set(server, pending);
}

function observedActiveWorkMs(sessionId: string, nowMs: number): number {
  const accumulated = activeWorkMsBySession.get(sessionId) ?? 0;
  const startedAt = workingSinceBySession.get(sessionId);
  return startedAt === undefined ? accumulated : accumulated + Math.max(0, nowMs - startedAt);
}

function buildOfferCandidates(server: ServerKey, nowMs: number): ReviewOfferCandidate[] {
  const installedSet = installedReviewAgentsByServer.get(server) ?? null;
  const accounts = agentAccountStatuses();
  const { planLimitsByVendor } = usageSnapshot();
  const liveSessions = Object.values(sessionsCollection.state.byId);
  return REVIEW_OFFER_AGENTS.map((agent) => {
    const installed = installedSet === null ? false : installedSet.has(agent);
    const agentAccounts = accounts.filter((account) => account.agent === agent);
    const signedIn = agentAccounts.length === 0 ? installed : agentAccounts.some((account) => account.login.state === 'signed-in');
    const vendorLimits = planLimitsByVendor[VENDOR_BY_REVIEW_AGENT[agent]];
    const sessionLimited = liveSessions.some((session) => session.agent === agent && session.usageLimit !== null && (session.usageLimit.resetsAtMs === null || session.usageLimit.resetsAtMs > nowMs));
    const limited = sessionLimited || isVendorPlanLimited(vendorLimits, nowMs);
    return { agent, installed, signedIn, limited, hasOpenQuota: vendorLimits !== null && !limited };
  });
}

export function reviewOfferOf(sessionId: string): ReviewOffer | null {
  const session = sessionsCollection.state.byId[sessionId];
  if (!session?.isWorktree) return null;
  const server = serverOfSession(sessionId);
  ensureInstalledAgentsLoaded(server);
  const payload = diffById.get(sessionId);
  if (!payload) return null;
  const nowMs = clock.nowMs();
  return computeReviewOffer({
    sessionAgent: session.agent,
    state: session.state,
    isWorktree: session.isWorktree,
    activeWorkMs: observedActiveWorkMs(sessionId, nowMs),
    files: filesOf(payload),
    reviewerResult: sessionReviewResultOf(sessionId),
    candidates: buildOfferCandidates(server, nowMs),
    dismissal: reviewOfferDismissalsPref.read()[sessionId] ?? null,
    nowMs,
  });
}

function pruneDismissalsForLiveSessions(dismissals: ReviewOfferDismissalMap): ReviewOfferDismissalMap {
  const liveById = sessionsCollection.state.byId;
  const pruned: ReviewOfferDismissalMap = {};
  for (const [id, entry] of Object.entries(dismissals)) {
    if (id in liveById) pruned[id] = entry;
  }
  return pruned;
}

export function dismissReviewOffer(sessionId: string): void {
  const offer = reviewOfferOf(sessionId);
  if (!offer) return;
  const current = pruneDismissalsForLiveSessions(reviewOfferDismissalsPref.read());
  reviewOfferDismissalsPref.write({
    ...current,
    [sessionId]: { dismissedUntilMs: clock.nowMs() + REVIEW_OFFER_DISMISS_COOLDOWN_MS, fingerprint: offer.fingerprint },
  });
  announce(sessionId);
}

function usageLimitMarker(usageLimit: { resetsAtMs: number | null } | null): string {
  if (usageLimit === null) return '';
  return usageLimit.resetsAtMs === null ? 'limited' : String(usageLimit.resetsAtMs);
}

function isSettledReviewState(state: SessionState | undefined): boolean {
  return state === STATES.COMPLETE || state === STATES.IDLE;
}

function handleSessionStateTransition(
  session: { id: string; state: SessionState; isWorktree: boolean },
  previous: SessionState | undefined,
  nowMs: number,
): void {
  if (session.state === STATES.RUNNING) {
    workingSinceBySession.set(session.id, nowMs);
    if (session.isWorktree && isSettledReviewState(previous)) announce(session.id);
    return;
  }
  const startedAt = workingSinceBySession.get(session.id);
  if (startedAt !== undefined) {
    activeWorkMsBySession.set(session.id, (activeWorkMsBySession.get(session.id) ?? 0) + Math.max(0, nowMs - startedAt));
    workingSinceBySession.delete(session.id);
  }
  if (!session.isWorktree) return;
  if (isSettledReviewState(session.state)) {
    ensureInstalledAgentsLoaded(serverOfSession(session.id));
    if (session.id === getSelectedId() && !diffById.has(session.id)) requestDiff(session.id);
    announce(session.id);
    return;
  }
  if (isSettledReviewState(previous)) announce(session.id);
}

watchAgentAccounts(announceSelectedOfferChange);
subscribeUsage((change) => {
  if (change === 'plan-limits') announceSelectedOfferChange();
});
watchCollection(
  sessionsCollection,
  (state) => Object.values(state.byId).map((session) => `${session.id}:${session.state}:${usageLimitMarker(session.usageLimit)}`).join(','),
  () => {
    const nowMs = clock.nowMs();
    let anyLimitChanged = false;
    for (const session of Object.values(sessionsCollection.state.byId)) {
      const limitKey = usageLimitMarker(session.usageLimit);
      if (lastObservedLimitBySession.get(session.id) !== limitKey) {
        lastObservedLimitBySession.set(session.id, limitKey);
        anyLimitChanged = true;
      }
      const previous = lastObservedStateBySession.get(session.id);
      if (previous === session.state) continue;
      lastObservedStateBySession.set(session.id, session.state);
      handleSessionStateTransition(session, previous, nowMs);
    }
    if (anyLimitChanged) announceSelectedOfferChange();
  },
);

export function reviewOf(sessionId: string): SessionReview | null {
  const ui = sessionUIs.get(sessionId);
  if (!ui) return null;
  const payload = diffById.get(sessionId) ?? null;
  const files = filesOf(payload);
  const diffError = diffErrorById.get(sessionId) ?? null;
  const view = reviewViewOf({
    status: statusById.get(sessionId) || 'none',
    reason: reasonById.get(sessionId) ?? null,
    isFetched: diffById.has(sessionId),
    hasCommits: payload?.hasCommits === true,
    hasDiffError: diffError !== null,
    isWorkspace: isWorkspaceSession(sessionId),
    state: ui.currentState,
    files,
  });
  return {
    ...view,
    sessionId,
    files,
    commits: payload?.commits ?? [],
    diffError,
    isWorkspace: isWorkspaceSession(sessionId),
    reviewState: reviewStateById.get(sessionId) ?? null,
    verification: verificationRunOf(sessionId),
    reviewerResult: sessionReviewResultOf(sessionId),
    reviewOffer: reviewOfferOf(sessionId),
  };
}

function requestDiff(sessionId: string) {
  sendControlMsg({ type: 'request-session-diff', id: sessionId });
  sendControlMsg({ type: 'request-review-state', id: sessionId });
  sendControlMsg({ type: 'request-verification', id: sessionId });
  sendControlMsg({ type: 'request-session-review', id: sessionId });
}

function dropDiffCache(sessionId: string): boolean {
  const hadCachedDiff = diffById.delete(sessionId);
  const hadDiffError = diffErrorById.delete(sessionId);
  return hadCachedDiff || hadDiffError;
}

function applyStatus(sessionId: string, nextStatus: string, { isSnapshot = false } = {}) {
  const previousStatus = statusById.get(sessionId);
  statusById.set(sessionId, nextStatus);
  const isSelected = sessionId === getSelectedId();
  if (shouldDropDiffCache(previousStatus, nextStatus)) {
    dropDiffCache(sessionId);
    if (isSelected) requestDiff(sessionId);
    announce(sessionId);
    return;
  }
  const hasCachedDiff = diffById.has(sessionId) || diffErrorById.has(sessionId);
  if (isSnapshot && hasCachedDiff) {
    if (isSelected) requestDiff(sessionId);
    if (!isSelected) dropDiffCache(sessionId);
  }
  announce(sessionId);
}

export function setMergeStatus(sessionId: string, status: string, reason: string | null = null) {
  const nextStatus = status || 'none';
  reasonById.set(sessionId, reason);
  applyStatus(sessionId, nextStatus);
}

export function seedMergeStatus(sessionId: string, status: string, reason: string | null = null) {
  reasonById.set(sessionId, reason);
  applyStatus(sessionId, status || 'none', { isSnapshot: true });
}

export function setSessionDiff(id: unknown, payload: SessionDiffPayload | null) {
  const sessionId = sessionIdOf(id);
  if (!sessionId) return;
  diffById.set(sessionId, payload);
  diffErrorById.delete(sessionId);
  announce(sessionId);
}

export function setSessionDiffError(id: unknown, message: string) {
  const sessionId = sessionIdOf(id);
  if (!sessionId) return;
  diffErrorById.set(sessionId, message);
  announce(sessionId);
}

export function setReviewState(id: unknown, state: unknown) {
  const sessionId = sessionIdOf(id);
  if (!sessionId) return;
  const parsed = ReviewState.safeParse(state);
  if (!parsed.success) return;
  reviewStateById.set(sessionId, parsed.data);
  announce(sessionId);
}

onVerificationRun(announce);

onSessionReviewResult(announce);

export function runSessionReview(sessionId: string, agent?: SessionReviewAgent) {
  void runSessionReviewAction(agent ? { id: sessionId, agent } : { id: sessionId });
}

export function noteWorktreeChanged(id: unknown) {
  const sessionId = sessionIdOf(id);
  if (!sessionId) return;
  if (sessionId === getSelectedId()) {
    requestDiff(sessionId);
    return;
  }
  if (dropDiffCache(sessionId)) announce(sessionId);
}

export function reloadReview(id: unknown) {
  if (id == null) return;
  const sessionId = sessionIdOf(id);
  if (!sessionId) return;
  requestDiff(sessionId);
}

export function refreshReview(id: unknown) {
  const sessionId = sessionIdOf(id);
  if (!sessionId || sessionId !== getSelectedId()) return;
  const isDiffStale = !diffById.has(sessionId) || diffErrorById.has(sessionId);
  if (isDiffStale) requestDiff(sessionId);
  announce(sessionId);
}

export function forgetReview(id: unknown) {
  const sessionId = sessionIdOf(id);
  statusById.delete(sessionId);
  reasonById.delete(sessionId);
  diffById.delete(sessionId);
  diffErrorById.delete(sessionId);
  activeWorkMsBySession.delete(sessionId);
  workingSinceBySession.delete(sessionId);
  lastObservedStateBySession.delete(sessionId);
  lastObservedLimitBySession.delete(sessionId);
  const storedDismissals = reviewOfferDismissalsPref.read();
  if (sessionId in storedDismissals) {
    const remaining = { ...storedDismissals };
    delete remaining[sessionId];
    reviewOfferDismissalsPref.write(remaining);
  }
  if (sessionId === getSelectedId()) {
    setSelectedId(null);
    return;
  }
  announce(sessionId);
}

function hasShowingSurface(): boolean {
  return [...onScreenSurfaces].some((surface) => !surface.hasAttribute('data-slot-held'));
}

export function syncWatch() {
  const wantedSessionId = hasShowingSurface() && document.visibilityState === 'visible' ? getSelectedId() : null;
  if (wantedSessionId === watchedSessionId) return;
  if (watchRenewTimer) clearInterval(watchRenewTimer);
  watchRenewTimer = null;
  const wantedServer = wantedSessionId === null ? null : serverOfSession(wantedSessionId);
  if (watchedServer !== null && watchedServer !== wantedServer) sendToOpenServer(watchedServer, { type: 'watch-session-changes', id: null });
  watchedSessionId = wantedSessionId;
  watchedServer = wantedServer;
  if (!wantedSessionId) return;
  sendControlMsg({ type: 'watch-session-changes', id: wantedSessionId });
  watchRenewTimer = setInterval(() => sendControlMsg({ type: 'watch-session-changes', id: wantedSessionId }), CHANGES_POLL_INTERVAL_MS);
}

export function watchReviewSurface(surface: Element): () => void {
  surfaceObserver ??= startWatchingSurfaces();
  surfaceObserver.observe(surface);
  return () => {
    surfaceObserver?.unobserve(surface);
    onScreenSurfaces.delete(surface);
    syncWatch();
  };
}

function startWatchingSurfaces() {
  document.addEventListener('visibilitychange', syncWatch);
  onSelectionChange((sessionId) => {
    if (sessionId) requestDiff(sessionId);
    syncWatch();
  });
  return new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) onScreenSurfaces.add(entry.target);
      if (!entry.isIntersecting) onScreenSurfaces.delete(entry.target);
    }
    syncWatch();
  });
}

const DIFF_LAYOUT_SCHEMA = {
  safeParse: (value: unknown): { success: true; data: DiffLayout } | { success: false } =>
    value === 'split' || value === 'unified' ? { success: true, data: value } : { success: false },
  parse: (value: unknown): DiffLayout => (value === 'split' ? 'split' : 'unified'),
};

export const reviewDiffLayoutPref = definePersisted<DiffLayout>({
  key: 'glimmervoid-review-diff-layout',
  schema: DIFF_LAYOUT_SCHEMA,
  fallback: 'unified',
});

export async function loadDiffFileContents(sessionId: string, file: ReaderFile): Promise<DiffFileContents> {
  if (!file.contentHash) throw new Error('Changes has no saved copy of this file to compare');
  const reply = await sendControlRequest('request-diff-file', { id: sessionId, path: file.path, oldBlobId: file.oldBlobId, newBlobId: file.contentHash }, { timeoutMs: 15000 });
  if (reply.type !== 'diff-file') throw new Error('Could not read the file');
  if (!reply.ok) throw new Error(reply.error ?? 'Could not read the file');
  return { oldContents: reply.oldContents, newContents: reply.newContents };
}

export async function sendReviewRequest(
  type: 'review-mark-viewed' | 'review-resolve-comment' | 'review-send-comment',
  payload: Record<string, unknown>,
): Promise<string | null> {
  try {
    const reply = await sendControlRequest(type, payload, { timeoutMs: 15000 });
    if (reply.type !== 'review-result') return 'The server sent an unexpected reply';
    return reply.ok ? null : reply.error ?? 'The server refused the change';
  } catch (error) {
    return reviewErrorText(error);
  }
}
