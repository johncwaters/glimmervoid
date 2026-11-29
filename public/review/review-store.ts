import { CHANGES_POLL_INTERVAL_MS } from '#shared/contracts/control-messages.ts';
import { ChangeMap } from '#shared/contracts/change-map.ts';
import { ReviewState } from '#shared/contracts/review-state.ts';
import { VerificationRun } from '#shared/contracts/verification.ts';
import { SessionReviewResult } from '#shared/contracts/session-review.ts';
import type { ChangeMapView } from '#shared/change-map-view-core.ts';
import { buildChangeMapView } from '#shared/change-map-view-core.ts';
import { sendControlMsg } from '../control-ws.ts';
import runSessionReviewAction from '../state/actions/run-session-review.ts';
import { sessionIdOf, sessionUIs } from '../session-card/card-registry.ts';
import { shouldDropDiffCache } from './diff-core.ts';
import type { SessionDiffPayload } from './review-copy-core.ts';
import type { ReaderFile, ReviewView } from './review-reader-core.ts';
import { readerFilesOf, reviewViewOf } from './review-reader-core.ts';
import { getSelectedId, onSelectionChange, setSelectedId } from './selection.ts';

export interface SessionReview extends ReviewView {
  sessionId: string;
  files: ReaderFile[];
  commits: SessionDiffPayload['commits'];
  diffError: string | null;
  changeMapView: ChangeMapView | null;
  isWorkspace: boolean;
  reviewState: ReviewState | null;
  verification: VerificationRun | null;
  reviewerResult: SessionReviewResult | null;
}

const statusById = new Map<string, string>();
const reasonById = new Map<string, string | null>();
const diffById = new Map<string, SessionDiffPayload | null>();
const diffErrorById = new Map<string, string>();
const mapById = new Map<string, ChangeMap | null>();
const reviewStateById = new Map<string, ReviewState>();
const verificationById = new Map<string, VerificationRun>();
const reviewerResultById = new Map<string, SessionReviewResult>();
const filesByPayload = new WeakMap<SessionDiffPayload, ReaderFile[]>();
const changeMapViewByMap = new WeakMap<ChangeMap, ChangeMapView>();
const listeners = new Set<(sessionId: string) => void>();
const onScreenSurfaces = new Set<Element>();
let watchedSessionId: string | null = null;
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

function changeMapViewOf(map: ChangeMap | null | undefined): ChangeMapView | null {
  if (!map) return null;
  const cached = changeMapViewByMap.get(map);
  if (cached) return cached;
  const view = buildChangeMapView(map);
  changeMapViewByMap.set(map, view);
  return view;
}

function isWorkspaceSession(sessionId: string) {
  return sessionUIs.get(sessionId)?.card.dataset.workspace !== undefined;
}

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
    changeMapView: changeMapViewOf(mapById.get(sessionId)),
    isWorkspace: isWorkspaceSession(sessionId),
    reviewState: reviewStateById.get(sessionId) ?? null,
    verification: verificationById.get(sessionId) ?? null,
    reviewerResult: reviewerResultById.get(sessionId) ?? null,
  };
}

function requestChangeMap(sessionId: string) {
  if (!mapById.has(sessionId)) mapById.set(sessionId, null);
  sendControlMsg({ type: 'request-change-map', id: sessionId });
}

function requestDiff(sessionId: string) {
  sendControlMsg({ type: 'request-session-diff', id: sessionId });
  sendControlMsg({ type: 'request-review-state', id: sessionId });
  sendControlMsg({ type: 'request-verification', id: sessionId });
  sendControlMsg({ type: 'request-session-review', id: sessionId });
  requestChangeMap(sessionId);
}

function dropDiffCache(sessionId: string): boolean {
  const hadCachedDiff = diffById.delete(sessionId);
  const hadDiffError = diffErrorById.delete(sessionId);
  const hadChangeMap = mapById.delete(sessionId);
  return hadCachedDiff || hadDiffError || hadChangeMap;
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
  const hasCachedDiff = diffById.has(sessionId) || diffErrorById.has(sessionId) || mapById.has(sessionId);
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

export function setChangeMap(id: unknown, map: unknown) {
  const sessionId = sessionIdOf(id);
  if (!sessionId) return;
  const parsed = ChangeMap.safeParse(map);
  if (!parsed.success || parsed.data.sessionId !== sessionId) return;
  mapById.set(sessionId, parsed.data);
  announce(sessionId);
}

export function setVerificationRun(id: unknown, run: unknown) {
  const sessionId = sessionIdOf(id);
  if (!sessionId) return;
  const parsed = VerificationRun.nullable().safeParse(run);
  if (!parsed.success) return;
  if (parsed.data === null || parsed.data.sessionId !== sessionId) {
    verificationById.delete(sessionId);
    announce(sessionId);
    return;
  }
  verificationById.set(sessionId, parsed.data);
  announce(sessionId);
}

export function setSessionReviewResult(id: unknown, result: unknown) {
  const sessionId = sessionIdOf(id);
  if (!sessionId) return;
  const parsed = SessionReviewResult.nullable().safeParse(result);
  if (!parsed.success) return;
  if (parsed.data === null || parsed.data.sessionId !== sessionId) {
    reviewerResultById.delete(sessionId);
    announce(sessionId);
    return;
  }
  reviewerResultById.set(sessionId, parsed.data);
  announce(sessionId);
}

export function runSessionReview(sessionId: string) {
  void runSessionReviewAction({ id: sessionId });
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

function hasChangeMapError(map: ChangeMap | null | undefined) {
  if (!map) return false;
  return Boolean(map.error) || map.repos.some((repo) => repo.error !== null);
}

export function refreshReview(id: unknown) {
  const sessionId = sessionIdOf(id);
  if (!sessionId || sessionId !== getSelectedId()) return;
  const isDiffStale = !diffById.has(sessionId) || diffErrorById.has(sessionId);
  const isChangeMapStale = !mapById.has(sessionId) || hasChangeMapError(mapById.get(sessionId));
  if (isDiffStale) requestDiff(sessionId);
  if (isChangeMapStale && !isDiffStale) requestChangeMap(sessionId);
  announce(sessionId);
}

export function forgetReview(id: unknown) {
  const sessionId = sessionIdOf(id);
  statusById.delete(sessionId);
  reasonById.delete(sessionId);
  diffById.delete(sessionId);
  diffErrorById.delete(sessionId);
  mapById.delete(sessionId);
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
  watchedSessionId = wantedSessionId;
  sendControlMsg({ type: 'watch-session-changes', id: wantedSessionId });
  if (!wantedSessionId) return;
  watchRenewTimer = setInterval(() => sendControlMsg({ type: 'watch-session-changes', id: wantedSessionId }), CHANGES_POLL_INTERVAL_MS);
}

export function watchReviewSurface(surface: Element) {
  surfaceObserver ??= startWatchingSurfaces();
  surfaceObserver.observe(surface);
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
