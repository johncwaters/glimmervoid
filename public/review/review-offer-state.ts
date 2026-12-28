import { clock } from '#shared/clock.ts';
import type { SessionReviewAgent } from '#shared/contracts/session-review.ts';
import { STATES } from '#shared/states.ts';
import type { SessionState } from '#shared/states.ts';
import { serverOfSession } from '../control-ws.ts';
import { requestResolvableAgents } from '../dialogs.ts';
import { HOME_SERVER } from '../server-key-core.ts';
import type { ServerKey } from '../server-url.ts';
import { agentAccountStatuses, watchAgentAccounts } from '../state/collections/agent-accounts.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { sessionReviewResultOf } from '../state/collections/session-review.ts';
import { onSettingsPayloadChanged } from '../state/collections/settings.ts';
import { watchCollection } from '../state/define-collection.ts';
import { definePersisted } from '../state/persist.ts';
import { accountPlanLimitsOf, subscribeUsage, usageSnapshot } from '../usage/usage-store.ts';
import type { PlanLimitsVendor } from '../usage/usage-store-core.ts';
import {
  REVIEW_OFFER_AGENTS,
  REVIEW_OFFER_DISMISS_COOLDOWN_MS,
  computeReviewOffer,
  diffFingerprintOf,
  isVendorPlanLimited,
  parseDismissalMap,
} from './review-offer-core.ts';
import type { ReviewOffer, ReviewOfferCandidate, ReviewOfferDismissalMap } from './review-offer-core.ts';
import type { ReaderFile } from './review-reader-core.ts';
import { reviewErrorText } from './review-reader-core.ts';

const VENDOR_BY_REVIEW_AGENT: Readonly<Record<SessionReviewAgent, PlanLimitsVendor>> = Object.freeze({
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
});

const DISMISSAL_MAP_SCHEMA = {
  safeParse: (value: unknown): { success: true; data: ReviewOfferDismissalMap } => ({ success: true, data: parseDismissalMap(value) }),
  parse: (value: unknown): ReviewOfferDismissalMap => parseDismissalMap(value),
};

const reviewOfferDismissalsPref = definePersisted<ReviewOfferDismissalMap>({
  key: 'glimmervoid-review-offer-dismissals',
  schema: DISMISSAL_MAP_SCHEMA,
  fallback: {},
});

const activeWorkMsBySession = new Map<string, number>();
const workingSinceBySession = new Map<string, number>();
const lastObservedStateBySession = new Map<string, SessionState>();
const lastObservedLimitBySession = new Map<string, string>();
const reviewedDiffBySession = new Map<string, { sig: string; fingerprint: string }>();
const installedReviewAgentsByServer = new Map<ServerKey, ReadonlySet<SessionReviewAgent>>();
const installedAgentsInFlightByServer = new Map<ServerKey, Promise<void>>();
let installedAgentsEpoch = 0;

interface OfferStateHost {
  getSelectedId(): string | null;
  filesForSession(sessionId: string): ReaderFile[] | null;
  hasDiff(sessionId: string): boolean;
  requestDiff(sessionId: string): void;
  announce(sessionId: string): void;
}

function isLaunchLoginSignedIn(
  agent: SessionReviewAgent,
  accounts: ReturnType<typeof agentAccountStatuses>,
  vendorLimits: unknown,
): boolean {
  if (accounts.length === 0) return false;
  const machineLogin = accounts.find((account) => account.agent === agent && account.accountId === null);
  if (machineLogin) return machineLogin.login.state === 'signed-in';
  return agent === 'antigravity' && vendorLimits !== null;
}

function observedActiveWorkMs(sessionId: string, nowMs: number): number {
  const accumulated = activeWorkMsBySession.get(sessionId) ?? 0;
  const startedAt = workingSinceBySession.get(sessionId);
  return startedAt === undefined ? accumulated : accumulated + Math.max(0, nowMs - startedAt);
}

function machinePlanLimitsFor(vendor: PlanLimitsVendor) {
  const machineLimits = accountPlanLimitsOf(vendor, null);
  if (machineLimits !== null) return machineLimits;
  const { planLimitsByVendor, accountPlanLimits } = usageSnapshot();
  const hasNamedAccountLimits = accountPlanLimits.some((entry) => {
    const record = entry as Record<string, unknown>;
    return record.vendor === vendor && typeof record.accountId === 'string' && record.accountId.length > 0;
  });
  return hasNamedAccountLimits ? null : planLimitsByVendor[vendor];
}

function buildOfferCandidates(server: ServerKey, nowMs: number): ReviewOfferCandidate[] {
  const installedSet = installedReviewAgentsByServer.get(server) ?? null;
  const accounts = agentAccountStatuses();
  const liveSessions = Object.values(sessionsCollection.state.byId);
  return REVIEW_OFFER_AGENTS.map((agent) => {
    const isInstalled = installedSet?.has(agent) === true;
    const vendor = VENDOR_BY_REVIEW_AGENT[agent];
    const vendorLimits = machinePlanLimitsFor(vendor);
    const isSignedIn = isInstalled && isLaunchLoginSignedIn(agent, accounts, vendorLimits);
    const isSessionLimited = liveSessions.some((session) => (
      serverOfSession(session.id) === server && session.agent === agent && session.accountId === null
      && session.usageLimit !== null && (session.usageLimit.resetsAtMs === null || session.usageLimit.resetsAtMs > nowMs)
    ));
    const isLimited = isSessionLimited || isVendorPlanLimited(vendorLimits, nowMs);
    return { agent, installed: isInstalled, signedIn: isSignedIn, limited: isLimited, hasOpenQuota: vendorLimits !== null && !isLimited };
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

function usageLimitMarker(usageLimit: { resetsAtMs: number | null } | null): string {
  if (usageLimit === null) return '';
  return usageLimit.resetsAtMs === null ? 'limited' : String(usageLimit.resetsAtMs);
}

function isSettledReviewState(state: SessionState | undefined): boolean {
  return state === STATES.COMPLETE || state === STATES.IDLE;
}

function announceSelected(host: OfferStateHost): void {
  const selectedId = host.getSelectedId();
  if (selectedId) host.announce(selectedId);
}

function ensureInstalledAgentsLoaded(host: OfferStateHost, server: ServerKey): void {
  if (installedReviewAgentsByServer.has(server) || installedAgentsInFlightByServer.has(server)) return;
  const requestEpoch = installedAgentsEpoch;
  const pending = requestResolvableAgents(server)
    .then((agents) => {
      if (agents === null || requestEpoch !== installedAgentsEpoch) return;
      const available = new Set<SessionReviewAgent>();
      for (const agent of agents) {
        if (REVIEW_OFFER_AGENTS.includes(agent.id as SessionReviewAgent)) available.add(agent.id as SessionReviewAgent);
      }
      installedReviewAgentsByServer.set(server, available);
      announceSelected(host);
    })
    .catch((error: unknown) => { console.warn(`[review-offer] list-agents failed: ${reviewErrorText(error)}`); })
    .finally(() => {
      if (installedAgentsInFlightByServer.get(server) === pending) installedAgentsInFlightByServer.delete(server);
    });
  installedAgentsInFlightByServer.set(server, pending);
}

function invalidateInstalledAgents(host: OfferStateHost): void {
  installedAgentsEpoch += 1;
  installedReviewAgentsByServer.clear();
  installedAgentsInFlightByServer.clear();
  const selectedId = host.getSelectedId();
  if (!selectedId) return;
  const server = serverOfSession(selectedId);
  if (server === HOME_SERVER) ensureInstalledAgentsLoaded(host, server);
  host.announce(selectedId);
}

function recordReviewedDiffIfDone(host: OfferStateHost, sessionId: string): void {
  const reviewOutcome = sessionReviewResultOf(sessionId);
  if (reviewOutcome?.status !== 'done') return;
  const files = host.filesForSession(sessionId);
  if (files === null) return;
  const existing = reviewedDiffBySession.get(sessionId);
  if (existing && existing.sig === reviewOutcome.sig) return;
  reviewedDiffBySession.set(sessionId, { sig: reviewOutcome.sig, fingerprint: diffFingerprintOf(files) });
}

function offerForSession(host: OfferStateHost, sessionId: string): ReviewOffer | null {
  const session = sessionsCollection.state.byId[sessionId];
  if (!session?.isWorktree) return null;
  const server = serverOfSession(sessionId);
  if (server !== HOME_SERVER) return null;
  ensureInstalledAgentsLoaded(host, server);
  const files = host.filesForSession(sessionId);
  if (files === null) return null;
  const nowMs = clock.nowMs();
  const reviewerResult = sessionReviewResultOf(sessionId);
  const reviewedRecord = reviewedDiffBySession.get(sessionId);
  const reviewedFingerprint = reviewerResult?.status === 'done' && reviewedRecord?.sig === reviewerResult.sig ? reviewedRecord.fingerprint : null;
  return computeReviewOffer({
    sessionAgent: session.agent, state: session.state, isWorktree: session.isWorktree,
    activeWorkMs: observedActiveWorkMs(sessionId, nowMs), files, reviewerResult, reviewedFingerprint,
    candidates: buildOfferCandidates(server, nowMs), dismissal: reviewOfferDismissalsPref.read()[sessionId] ?? null, nowMs,
  });
}

function dismissOfferForSession(host: OfferStateHost, sessionId: string): void {
  const offer = offerForSession(host, sessionId);
  if (!offer) return;
  const current = pruneDismissalsForLiveSessions(reviewOfferDismissalsPref.read());
  reviewOfferDismissalsPref.write({
    ...current,
    [sessionId]: { dismissedUntilMs: clock.nowMs() + REVIEW_OFFER_DISMISS_COOLDOWN_MS, fingerprint: offer.fingerprint },
  });
  host.announce(sessionId);
}

function forgetOfferForSession(sessionId: string): void {
  activeWorkMsBySession.delete(sessionId);
  workingSinceBySession.delete(sessionId);
  lastObservedStateBySession.delete(sessionId);
  lastObservedLimitBySession.delete(sessionId);
  reviewedDiffBySession.delete(sessionId);
  const storedDismissals = reviewOfferDismissalsPref.read();
  if (sessionId in storedDismissals) {
    const remaining = { ...storedDismissals };
    delete remaining[sessionId];
    reviewOfferDismissalsPref.write(remaining);
  }
}

function handleStateTransition(
  host: OfferStateHost,
  session: { id: string; state: SessionState; isWorktree: boolean },
  previous: SessionState | undefined,
  nowMs: number,
): void {
  if (session.state === STATES.RUNNING) {
    workingSinceBySession.set(session.id, nowMs);
    if (session.isWorktree && isSettledReviewState(previous)) host.announce(session.id);
    return;
  }
  const startedAt = workingSinceBySession.get(session.id);
  if (startedAt !== undefined) {
    activeWorkMsBySession.set(session.id, (activeWorkMsBySession.get(session.id) ?? 0) + Math.max(0, nowMs - startedAt));
    workingSinceBySession.delete(session.id);
  }
  if (!session.isWorktree) return;
  if (isSettledReviewState(session.state)) {
    const server = serverOfSession(session.id);
    if (server === HOME_SERVER) ensureInstalledAgentsLoaded(host, server);
    if (session.id === host.getSelectedId() && !host.hasDiff(session.id)) host.requestDiff(session.id);
    host.announce(session.id);
    return;
  }
  if (isSettledReviewState(previous)) host.announce(session.id);
}

function syncSessionsForOffers(host: OfferStateHost): void {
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
    handleStateTransition(host, session, previous, nowMs);
  }
  if (anyLimitChanged) announceSelected(host);
}

export function createReviewOfferState(host: OfferStateHost) {
  watchAgentAccounts(() => invalidateInstalledAgents(host));
  onSettingsPayloadChanged(() => invalidateInstalledAgents(host));
  subscribeUsage((change) => { if (change === 'plan-limits') announceSelected(host); });
  watchCollection(
    sessionsCollection,
    (state) => Object.values(state.byId).map((session) => `${session.id}:${session.state}:${usageLimitMarker(session.usageLimit)}`).join(','),
    () => syncSessionsForOffers(host),
  );
  return {
    offerOf: (sessionId: string) => offerForSession(host, sessionId),
    dismiss: (sessionId: string) => dismissOfferForSession(host, sessionId),
    forget: forgetOfferForSession,
    recordReviewedDiffIfDone: (sessionId: string) => recordReviewedDiffIfDone(host, sessionId),
  };
}
