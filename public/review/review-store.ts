import { errorMessage } from '#shared/text.ts';
import { CHANGES_POLL_INTERVAL_MS } from '#shared/contracts/control-messages.ts';
import { ReviewState } from '#shared/contracts/review-state.ts';
import type { VerificationRun } from '#shared/contracts/verification.ts';
import type { ReviewHandback, SessionReviewAgent, SessionReviewResult } from '#shared/contracts/session-review.ts';
import { sendControlMsg, sendControlRequest, sendToOpenServer, serverOfSession } from '../control-ws.ts';
import type { ServerKey } from '../server-url.ts';
import { HOME_SERVER } from '../server-url.ts';
import { SESSION_REVIEW_SEND_MIN_PROTOCOL } from '#shared/contracts/machines.ts';
import { linkedMachines } from '../state/collections/machines.ts';
import { definePersisted } from '../state/persist.ts';
import runSessionReviewAction from '../state/actions/run-session-review.ts';
import sendSessionReviewAction from '../state/actions/send-session-review.ts';
import { onSessionReviewResult, sessionReviewHandbackOf, sessionReviewResultOf } from '../state/collections/session-review.ts';
import { onVerificationRun, verificationRunOf } from '../state/collections/verification.ts';
import { sessionIdOf, sessionUIs } from '../session-card/card-registry.ts';
import { shouldDropDiffCache } from './diff-core.ts';
import type { SessionDiffPayload } from './review-copy-core.ts';
import type { DiffFileContents } from './diff-view.ts';
import type { ReviewOffer } from './review-offer-core.ts';
import { createReviewOfferState } from './review-offer-state.ts';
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
  canSendFindings: boolean;
  reviewHandback: ReviewHandback | null;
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

const offerState = createReviewOfferState({
  getSelectedId,
  filesForSession: (sessionId) => {
    const payload = diffById.get(sessionId);
    return payload ? filesOf(payload) : null;
  },
  hasDiff: (sessionId) => diffById.has(sessionId),
  requestDiff,
  announce,
});

export function reviewOfferOf(sessionId: string): ReviewOffer | null {
  return offerState.offerOf(sessionId);
}

export function dismissReviewOffer(sessionId: string): void {
  offerState.dismiss(sessionId);
}

export function reviewOf(sessionId: string): SessionReview | null {
  const ui = sessionUIs.get(sessionId);
  if (!ui) return null;
  const payload = diffById.get(sessionId) ?? null;
  const files = filesOf(payload);
  const diffError = diffErrorById.get(sessionId) ?? null;
  const reviewerResult = sessionReviewResultOf(sessionId);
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
    reviewerResult,
    reviewOffer: reviewOfferOf(sessionId),
    canSendFindings: canSendFindingsFor(sessionId),
    reviewHandback: sessionReviewHandbackOf(sessionId),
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

onSessionReviewResult((sessionId) => {
  offerState.recordReviewedDiffIfDone(sessionId);
  announce(sessionId);
});

export function runSessionReview(sessionId: string, agent?: SessionReviewAgent) {
  void runSessionReviewAction(agent ? { id: sessionId, agent } : { id: sessionId });
}

function canSendFindingsFor(sessionId: string): boolean {
  const server = serverOfSession(sessionId);
  if (server === HOME_SERVER) return true;
  const machine = linkedMachines().find((entry) => entry.machine.id === server)?.machine;
  return typeof machine?.negotiatedProtocol === 'number' && machine.negotiatedProtocol >= SESSION_REVIEW_SEND_MIN_PROTOCOL;
}

export function sendReviewFindings(sessionId: string, startedAt: number): void {
  sendSessionReviewAction({ id: sessionId, startedAt }).catch((error: unknown) => {
    console.warn(`[review] sending findings for ${sessionId} failed: ${errorMessage(error)}`);
  });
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
  offerState.forget(sessionId);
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
