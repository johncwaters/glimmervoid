import type { Session } from '../../session/sessions.ts';
import { parseStoredWakeFile } from '../../shared/contracts/wakes.ts';
import type { AgentWakeRequest, DeliveredWakeEntry, Wake, WakeKind, WakeOrigin, WakeStoreFile, WakeView } from '../../shared/contracts/wakes.ts';
import { MAX_ALARMS } from '../../shared/contracts/watcher-link.ts';
import type { Alarm } from '../../shared/contracts/watcher-link.ts';
import { clock } from '../../shared/clock.ts';
import { WAKE_LOST_EVENT } from '../../shared/glimmervoid-lines.ts';
import { STATES } from '../../shared/states.ts';
import { unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import { createJsonStateStore } from '../json-file.ts';
import { admitWake, afterFire, afterSkipped, alarmsOf, decideDueWake, describeWakeFailedNote, describeWakeLine, parseSourceRef, parseWakeWhen, viewOfWake, DEFAULT_WAKE_LIMITS, WAKE_RECHECK_MS } from '../core/wake-core.ts';
import type { WakeFailureCause, WakeLimits } from '../core/wake-core.ts';
import type { AgentRefusalReply, AgentReplyOf } from '../core/agent-api-core.ts';
import type { ChildChannels } from '../agent-api/child-channels.ts';
import { buildSourceWakeSchedule, createPackWakeSourcePort, maybePollDueSource, readWakeEventsReply, wakeKeyOf } from './wake-source-poller.ts';
import type { DeliveredSourceEvents, WakeSourcePort } from './wake-source-poller.ts';

interface WakeSpawnGate {
  run: (task: () => unknown, options?: { isStillWanted?: () => boolean; claimant?: Session }) => Promise<unknown>;
}

type ResumeOutcome = 'started-delivered' | 'started-from-brief' | 'start-failed' | 'not-wanted';

type WakeLinePort = Pick<ChildChannels, 'watchOperatorInput' | 'msSinceOperatorInputOf' | 'hasOperatorDraftOf' | 'isWakeLineInFlight' | 'submitWakeLine'>;

interface WakeWiringOptions {
  filePath: string | null;
  findLiveSession(sessionId: string): Session | null;
  wakeLines: WakeLinePort;
  wakeSources?: WakeSourcePort | null;
  limits?: WakeLimits;
  spawnGate?: WakeSpawnGate | null;
  budgetHoldReason?: () => string | null;
  onSessionWakesChange?: (sessionId: string, wakes: WakeView[]) => void;
  setTimeoutFn: SetTimeoutFn;
  clearTimeoutFn: ClearTimeoutFn;
  now: () => number;
  logger: Pick<Console, 'warn'>;
}

interface AgentWakeCaller {
  origin?: Extract<WakeOrigin, 'agent' | 'parent'>;
  setByName?: string;
}

function isAgentManagedOrigin(origin: WakeOrigin): boolean {
  return origin === 'agent' || origin === 'parent';
}

const STORE_VERSION = 3;
const LONGEST_WAKE_TIMER_MS = 24 * 60 * 60 * 1000;
const MAX_DELIVERED_WAKE_CACHE = 200;
const KEPT_STATUSES: ReadonlySet<Wake['status']> = new Set(['pending', 'missed', 'failed']);
const FIRE_TIME_FORMAT = { dayKeyOf: (ms: number) => clock.dayKeyOf(ms), hourMinuteOf: (ms: number) => clock.format(ms, 'hour-minute') };

function recordDeliveredEvents(cache: Map<string, DeliveredSourceEvents>, key: string, entry: DeliveredSourceEvents): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size <= MAX_DELIVERED_WAKE_CACHE) return;
  const oldestKey = cache.keys().next().value;
  if (oldestKey !== undefined) cache.delete(oldestKey);
}

function purgeSessionDeliveredEvents(cache: Map<string, DeliveredSourceEvents>, sessionId: string): boolean {
  const before = cache.size;
  for (const [key, entry] of cache) {
    if (entry.sessionId === sessionId) cache.delete(key);
  }
  return cache.size !== before;
}

function replaceWakeInList(list: readonly Wake[], updated: Wake): Wake[] {
  return list.flatMap((wake) => {
    if (wake.id !== updated.id || wake.sessionId !== updated.sessionId) return [wake];
    return KEPT_STATUSES.has(updated.status) ? [updated] : [];
  });
}

function withoutWake(list: readonly Wake[], wake: Wake): Wake[] {
  return list.filter((stored) => stored.id !== wake.id || stored.sessionId !== wake.sessionId);
}

function isResumableState(state: Session['state']): boolean {
  return state === STATES.DORMANT || state === STATES.DONE;
}

function earliestPendingDueAt(wakes: readonly Wake[], resumingWakeIds: ReadonlySet<string>, recheckAtById: ReadonlyMap<string, number>): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const wake of wakes) {
    if (wake.status !== 'pending' || resumingWakeIds.has(wake.id)) continue;
    const dueAt = Math.max(wake.nextFireAt, recheckAtById.get(wake.id) ?? 0);
    if (dueAt < earliest) earliest = dueAt;
  }
  return earliest;
}

function adoptDeliveredCache(cache: Map<string, DeliveredWakeEntry>, recentDelivered: readonly DeliveredWakeEntry[] | undefined, removedSessionIds: ReadonlySet<string>): void {
  for (const entry of recentDelivered ?? []) {
    if (!removedSessionIds.has(entry.sessionId)) recordDeliveredEvents(cache, wakeKeyOf(entry.sessionId, entry.wakeId), entry);
  }
}

function createRemovalTracker() {
  const inFlightCount = new Map<string, number>();
  const removed = new Set<string>();
  let phase: 'loading' | 'loaded' = 'loading';
  return {
    isLoaded(): boolean { return phase === 'loaded'; },
    markLoaded() {
      phase = 'loaded';
      for (const sessionId of [...removed]) if (!inFlightCount.has(sessionId)) removed.delete(sessionId);
    },
    markRemoved(sessionId: string) { if (phase === 'loading' || inFlightCount.has(sessionId)) removed.add(sessionId); },
    isRemoved(sessionId: string): boolean { return removed.has(sessionId); },
    snapshot(): ReadonlySet<string> { return removed; },
    track<Outcome>(sessionId: string, run: () => Promise<Outcome>): Promise<Outcome> {
      inFlightCount.set(sessionId, (inFlightCount.get(sessionId) ?? 0) + 1);
      return run().finally(() => {
        const remaining = (inFlightCount.get(sessionId) ?? 1) - 1;
        if (remaining > 0) { inFlightCount.set(sessionId, remaining); return; }
        inFlightCount.delete(sessionId);
        if (phase === 'loaded') removed.delete(sessionId);
      });
    },
  };
}

function didSessionStart(session: Session): boolean {
  return !session._destroyed && !isResumableState(session.state) && session.state !== STATES.FAILED;
}

function isSessionTeardownPending(session: Session): boolean {
  return typeof session._teardownPending === 'function' && session._teardownPending();
}

async function launchAsleepSession(session: Session, resumePrompt: string): Promise<'launched' | 'teardown-pending' | 'failed'> {
  if (session.state !== STATES.DONE) {
    await session.start({ resumePrompt });
    return 'launched';
  }
  if (isSessionTeardownPending(session)) return 'teardown-pending';
  session.holdResumePromptForNextStart(resumePrompt);
  if (!session.restart()) {
    session.holdResumePromptForNextStart(null);
    return isSessionTeardownPending(session) || session._destroyed ? 'teardown-pending' : 'failed';
  }
  await session._startPending;
  return 'launched';
}

async function startAsleepSession(wake: Wake, session: Session, isStillWanted: () => boolean): Promise<ResumeOutcome> {
  if (!isStillWanted()) return 'not-wanted';
  const resumePrompt = describeWakeLine(wake, FIRE_TIME_FORMAT.hourMinuteOf);
  let hasDeliveredInput = false;
  const noteDelivered = () => { hasDeliveredInput = true; };
  session.once('delivered-input', noteDelivered);
  let launchOutcome: 'launched' | 'teardown-pending' | 'failed' = 'failed';
  try {
    launchOutcome = await launchAsleepSession(session, resumePrompt);
  } finally {
    session.off('delivered-input', noteDelivered);
  }
  if (launchOutcome === 'teardown-pending' || session._destroyed) return 'not-wanted';
  if (launchOutcome === 'failed' || !didSessionStart(session)) return 'start-failed';
  if (session.state === STATES.INITIALIZING) return 'started-from-brief';
  return hasDeliveredInput ? 'started-delivered' : 'started-from-brief';
}

function recentDeliveredListOf(cache: ReadonlyMap<string, DeliveredWakeEntry>): DeliveredWakeEntry[] | undefined {
  return cache.size === 0 ? undefined : [...cache.values()];
}

function anchorWakeGrace(wake: Wake, anchorMs: number, nowMs: number): Wake {
  const clampedAnchor = Math.min(anchorMs, nowMs);
  return wake.nextFireAt < clampedAnchor ? { ...wake, nextFireAt: clampedAnchor } : wake;
}

function refusal(status: number, error: string): AgentRefusalReply {
  return { status, body: { ok: false, error } };
}

const LOST_STATUSES: ReadonlySet<Wake['status']> = new Set(['missed', 'failed', 'cancelled']);

function tellSessionOfLostWake(session: Session | null | undefined, status: Wake['status']): void {
  if (LOST_STATUSES.has(status)) session?.emit(WAKE_LOST_EVENT);
}

function createWakeWiring({ filePath, findLiveSession, wakeLines, wakeSources = null, limits = DEFAULT_WAKE_LIMITS, spawnGate = null, budgetHoldReason = () => null, onSessionWakesChange = () => {}, setTimeoutFn, clearTimeoutFn, now, logger }: WakeWiringOptions) {
  let wakes: Wake[] = [];
  let lastWakeNumber = 0;
  let timer: TimerHandle | null = null;
  let persistRetryTimer: TimerHandle | null = null;
  const recheckAtById = new Map<string, number>();
  let lastBudgetHeldAtMs = Number.NEGATIVE_INFINITY;
  const budgetHeldWakeIds = new Set<string>();
  const lastRateLimitedAtMsBySessionId = new Map<string, number>();
  const activeWakeIds = new Set<string>();
  const removals = createRemovalTracker();
  const deliveredByWakeKey = new Map<string, DeliveredSourceEvents>();
  const watchedSessions = new WeakSet<Session>();
  const alarmListeners = new Set<() => void>();
  let announcedAlarmsDigest = '[]';

  const store = createJsonStateStore<WakeStoreFile>({
    name: 'wakes', filePath, parse: parseStoredWakeFile,
    adopt: (loaded) => {
      wakes = (loaded?.wakes ?? []).filter((wake) => !removals.isRemoved(wake.sessionId));
      lastWakeNumber = loaded?.lastWakeNumber ?? 0;
      adoptDeliveredCache(deliveredByWakeKey, loaded?.recentDelivered, removals.snapshot());
      removals.markLoaded(); noteAlarmsMayHaveChanged(); armTimer();
      for (const sessionId of sessionIdsWithPendingWakes()) announce(sessionId);
    },
    warn: (message, fields) => logger.warn(`[wakes] ${message} ${JSON.stringify(fields)}`),
  });

  async function persist(): Promise<boolean> {
    const recentDelivered = recentDeliveredListOf(deliveredByWakeKey);
    const file: WakeStoreFile = { version: STORE_VERSION, lastWakeNumber, wakes: wakes.filter((wake) => KEPT_STATUSES.has(wake.status)), ...(recentDelivered ? { recentDelivered } : {}) };
    return (await store.write(file, () => `${JSON.stringify(file, null, 2)}\n`)) || filePath === null;
  }

  async function persistUntilWritten(): Promise<void> {
    if (await persist() || persistRetryTimer !== null) return;
    persistRetryTimer = unrefTimer(setTimeoutFn(() => { persistRetryTimer = null; void persistUntilWritten(); }, WAKE_RECHECK_MS));
  }

  function pendingWakesOf(sessionId: string): Wake[] {
    return wakes.filter((wake) => wake.sessionId === sessionId && wake.status === 'pending');
  }

  function pendingViewsOf(sessionId: string): WakeView[] {
    const nowMs = now();
    return pendingWakesOf(sessionId).sort((left, right) => left.nextFireAt - right.nextFireAt).map((wake) => viewOfWake(wake, nowMs, FIRE_TIME_FORMAT));
  }

  function sessionIdsWithPendingWakes(): Set<string> {
    return new Set(wakes.filter((wake) => wake.status === 'pending').map((wake) => wake.sessionId));
  }

  function announce(sessionId: string): void {
    onSessionWakesChange(sessionId, pendingViewsOf(sessionId));
  }

  function pendingWakesBySession(): { sessionId: string; wakes: WakeView[] }[] {
    return [...sessionIdsWithPendingWakes()].map((sessionId) => ({ sessionId, wakes: pendingViewsOf(sessionId) }));
  }

  const replaceWake = (updated: Wake) => { wakes = replaceWakeInList(wakes, updated); };

  function alarms(): Alarm[] {
    return alarmsOf(wakes, MAX_ALARMS);
  }

  function noteAlarmsMayHaveChanged(): void {
    const alarmsDigest = JSON.stringify(alarms());
    if (alarmsDigest === announcedAlarmsDigest) return;
    announcedAlarmsDigest = alarmsDigest;
    for (const listener of alarmListeners) listener();
  }

  function onAlarmsMayHaveChanged(listener: () => void): void {
    alarmListeners.add(listener);
  }

  function armTimer(): void {
    if (timer) clearTimeoutFn(timer);
    timer = null;
    const earliestDueAt = earliestPendingDueAt(wakes, activeWakeIds, recheckAtById);
    if (!Number.isFinite(earliestDueAt)) return;
    timer = unrefTimer(setTimeoutFn(evaluate, Math.min(LONGEST_WAKE_TIMER_MS, Math.max(0, earliestDueAt - now()))));
  }

  function evaluateSoon(): void {
    unrefTimer(setTimeoutFn(evaluate, 0));
  }

  function cancelWakesOf(sessionId: string): void {
    removals.markRemoved(sessionId);
    const didPurgeDelivered = purgeSessionDeliveredEvents(deliveredByWakeKey, sessionId);
    const before = wakes.length;
    wakes = wakes.filter((wake) => wake.sessionId !== sessionId);
    if (wakes.length === before && !didPurgeDelivered) return;
    void persistUntilWritten(); noteAlarmsMayHaveChanged(); armTimer();
  }

  function noteBudgetHoldReleased(): void {
    for (const wakeId of budgetHeldWakeIds) recheckAtById.delete(wakeId);
    evaluateSoon();
  }

  function watchSession(session: Session): void {
    if (watchedSessions.has(session)) return;
    watchedSessions.add(session);
    const wakeReady = () => { for (const wake of pendingWakesOf(session.id)) recheckAtById.delete(wake.id); evaluateSoon(); };
    if (pendingWakesOf(session.id).length > 0) wakeReady();
    wakeLines.watchOperatorInput(session);
    session.on('state-change', wakeReady);
    session.on('turn-end-held', wakeReady);
    session.once('teardown', ({ cause }: { cause?: string }) => { if (cause === 'removed') cancelWakesOf(session.id); });
  }

  function pendingWakeById(wakeId: string): Wake | undefined {
    return wakes.find((stored) => stored.id === wakeId && stored.status === 'pending');
  }

  function settleWake(wake: Wake, settled: Wake, { shouldPersist = true }: { shouldPersist?: boolean } = {}): void {
    recheckAtById.delete(wake.id); replaceWake(settled);
    if (shouldPersist) void persistUntilWritten();
    noteAlarmsMayHaveChanged(); announce(wake.sessionId); tellSessionOfLostWake(findLiveSession(wake.sessionId), settled.status);
  }

  function settleDelivery(wakeId: string, isSubmitted: boolean): void {
    const wake = pendingWakeById(wakeId);
    if (wake && !isSubmitted) { recheckAtById.set(wake.id, now() + WAKE_RECHECK_MS); armTimer(); return; }
    if (wake && wake.schedule.kind === 'source' && wake.schedule.pendingEvents.length > 0) recordDeliveredEvents(deliveredByWakeKey, wakeKeyOf(wake.sessionId, wake.id), { sessionId: wake.sessionId, wakeId: wake.id, source: `${wake.schedule.pack}/${wake.schedule.job}`, events: wake.schedule.pendingEvents });
    if (wake) settleWake(wake, afterFire(wake, now(), limits));
    evaluateSoon();
  }

  function failWake(wake: Wake, session: Session, cause: WakeFailureCause): void {
    settleWake(wake, { ...wake, status: 'failed' });
    session.raiseAttention('wake-failed', describeWakeFailedNote(wake, cause));
  }

  async function runResume(wake: Wake, session: Session): Promise<ResumeOutcome> {
    const isStillWanted = () => !session._destroyed && isResumableState(session.state) && session._startPending === null && !isSessionTeardownPending(session) && pendingWakeById(wake.id) !== undefined && now() - wake.nextFireAt <= limits.missedGraceMs;
    const startTask = () => startAsleepSession(wake, session, isStillWanted);
    try {
      const outcome = await (spawnGate ? spawnGate.run(startTask, { isStillWanted, claimant: session }) : startTask());
      return outcome === 'started-delivered' || outcome === 'started-from-brief' || outcome === 'start-failed' ? outcome : 'not-wanted';
    } catch (error) {
      logger.warn(`[wakes] resuming ${session.id} for wake ${wake.id} failed: ${error instanceof Error ? error.message : String(error)}`);
      return 'start-failed';
    }
  }

  async function resumeWithLine(wake: Wake, session: Session): Promise<void> {
    activeWakeIds.add(wake.id);
    const outcome = await runResume(wake, session);
    activeWakeIds.delete(wake.id);
    const stillPending = pendingWakeById(wake.id);
    if (outcome === 'started-delivered' && stillPending) { settleDelivery(wake.id, true); return; }
    if (outcome === 'start-failed' && stillPending) failWake(stillPending, session, 'start-failed');
    evaluateSoon();
  }

  function deliver(wake: Wake, session: Session, nowMs: number): void {
    recheckAtById.set(wake.id, nowMs + WAKE_RECHECK_MS);
    wakeLines.submitWakeLine(session, describeWakeLine(wake, FIRE_TIME_FORMAT.hourMinuteOf), (isSubmitted) => settleDelivery(wake.id, isSubmitted), { when: session.isWaitingOnRateLimit ? 'now' : 'idle' });
  }

  function evaluateWake(wake: Wake, nowMs: number): void {
    if (budgetHeldWakeIds.delete(wake.id)) lastBudgetHeldAtMs = nowMs;
    if (budgetHoldReason() !== null) {
      lastBudgetHeldAtMs = nowMs;
      recheckAtById.set(wake.id, clock.startOfDay(nowMs, -1));
      budgetHeldWakeIds.add(wake.id);
      return;
    }
    const graceAnchoredWake = anchorWakeGrace(wake, lastBudgetHeldAtMs, nowMs);
    const session = findLiveSession(wake.sessionId);
    if (!session) {
      if (nowMs - graceAnchoredWake.nextFireAt > limits.missedGraceMs) { settleWake(wake, afterSkipped(wake, 'missed', nowMs, limits)); return; }
      recheckAtById.set(wake.id, graceAnchoredWake.nextFireAt + limits.missedGraceMs + 1);
      return;
    }
    watchSession(session);
    if (maybePollDueSource(wake, session, { wakeSources, activeWakeIds, recheckAtById, limits, pendingWakeById, failWake, settleWake, evaluateSoon, armTimer, now, logger })) return;
    const rateLimitResetsAtMs = session.isWaitingOnRateLimit ? session._usageLimit?.resetsAtMs ?? null : null;
    if (session.isWaitingOnRateLimit && (rateLimitResetsAtMs === null || rateLimitResetsAtMs > nowMs)) lastRateLimitedAtMsBySessionId.set(session.id, nowMs);
    const limitAnchor = Math.max(lastRateLimitedAtMsBySessionId.get(session.id) ?? Number.NEGATIVE_INFINITY, rateLimitResetsAtMs ?? Number.NEGATIVE_INFINITY);
    const limitAnchoredWake = anchorWakeGrace(graceAnchoredWake, limitAnchor, nowMs);
    const decision = decideDueWake(limitAnchoredWake, {
      nowMs, sessionState: session.state, isBetweenTurns: session.isBetweenTurns(), isWaitingOnRateLimit: session.isWaitingOnRateLimit, rateLimitResetsAtMs, hasConversationId: Boolean(session._resumeSessionId), isSpawnedChild: session.parent !== null, isTeardownPending: isSessionTeardownPending(session), isDelivering: wakeLines.isWakeLineInFlight(session), msSinceOperatorInput: wakeLines.msSinceOperatorInputOf(session), hasOperatorDraft: wakeLines.hasOperatorDraftOf(session),
    }, limits);
    switch (decision.kind) {
      case 'wait': recheckAtById.set(wake.id, decision.untilMs); return;
      case 'missed': settleWake(wake, afterSkipped(wake, 'missed', nowMs, limits)); session.raiseAttention('wake-failed', describeWakeFailedNote(wake, 'missed')); return;
      case 'failed': failWake(wake, session, decision.cause); return;
      case 'resume-with-line': void resumeWithLine(wake, session); return;
      case 'type-line': deliver(wake, session, nowMs); return;
    }
  }

  function evaluate(): void {
    const nowMs = now();
    const dueWakes = wakes.filter((wake) => wake.status === 'pending' && !activeWakeIds.has(wake.id) && wake.nextFireAt <= nowMs && (recheckAtById.get(wake.id) ?? 0) <= nowMs).sort((left, right) => left.nextFireAt - right.nextFireAt);
    for (const wake of dueWakes) evaluateWake(wake, nowMs);
    armTimer();
  }

  function schedule(session: Session, kind: Exclude<WakeKind, 'source'>, when: string, text: string, caller: AgentWakeCaller = {}): Promise<AgentReplyOf<'wake'>> {
    return removals.track(session.id, async () => {
      await store.load(); const setAt = now();
      const parsed = parseWakeWhen(kind, when, setAt, clock.timezone(), limits);
      return parsed.ok ? addWake(session, { schedule: parsed.schedule, setAt, nextFireAt: parsed.nextFireAt }, text, caller.origin ?? 'agent', caller.setByName) : refusal(400, parsed.reason);
    });
  }

  function scheduleOnSource(session: Session, request: Extract<AgentWakeRequest, { sub: 'on' }>, caller: AgentWakeCaller = {}): Promise<AgentReplyOf<'wake'>> {
    return removals.track(session.id, async () => {
      await store.load(); const parts = parseSourceRef(request.source);
      const found = parts && wakeSources ? wakeSources.findSource(parts.pack, parts.job) : null;
      if (!found) return refusal(404, `no approved pack wake source ${request.source}; glimmervoid wake sources lists them`);
      const setAt = now();
      return addWake(session, { schedule: buildSourceWakeSchedule(found, request), setAt, nextFireAt: setAt }, request.text, caller.origin ?? 'agent', caller.setByName);
    });
  }

  async function addWake(session: Session, candidate: Pick<Wake, 'schedule' | 'setAt' | 'nextFireAt'>, text: string, origin: WakeOrigin, setByName?: string): Promise<AgentReplyOf<'wake'>> {
    if (session._destroyed || removals.isRemoved(session.id)) return refusal(409, 'this session was removed');
    const timezone = clock.timezone();
    const countedPendingWakes = isAgentManagedOrigin(origin) ? pendingWakesOf(session.id).filter((pending) => isAgentManagedOrigin(pending.origin)) : [];
    const admission = admitWake(countedPendingWakes, candidate, limits);
    if (!admission.ok) return refusal(409, admission.reason);
    const wake: Wake = { id: `w${lastWakeNumber + 1}`, sessionId: session.id, text, status: 'pending', origin, ...(setByName ? { setByName } : {}), ...candidate };
    lastWakeNumber += 1; activeWakeIds.add(wake.id); wakes = [...wakes, wake];
    const isSaved = await persist(); activeWakeIds.delete(wake.id);
    if (!isSaved) { wakes = withoutWake(wakes, wake); return refusal(503, 'Glimmervoid could not save the wake, so it is not set'); }
    if (session._destroyed || removals.isRemoved(session.id)) { wakes = withoutWake(wakes, wake); await persistUntilWritten(); return refusal(409, 'this session was removed'); }
    watchSession(session); noteAlarmsMayHaveChanged(); armTimer(); announce(session.id);
    const view = viewOfWake(wake, candidate.setAt, FIRE_TIME_FORMAT);
    return { status: 200, body: { ok: true, wake: view, timezone, note: `wake ${wake.id} set: fires ${view.nextFire}, ${timezone}` } };
  }

  function cancel(sessionId: string, wakeId: string, canceller: 'agent' | 'operator'): Promise<AgentReplyOf<'wake'>> {
    return removals.track(sessionId, async () => {
      await store.load(); const wake = pendingWakesOf(sessionId).find((pending) => pending.id === wakeId);
      if (!wake) return refusal(404, `this session has no pending wake ${wakeId}; glimmervoid wake list shows them`);
      if (!isAgentManagedOrigin(wake.origin) && canceller === 'agent') return refusal(403, `the operator set wake ${wakeId}, so only the operator can cancel it`);
      const deliveredKey = wakeKeyOf(sessionId, wakeId); const previousDelivered = deliveredByWakeKey.get(deliveredKey);
      deliveredByWakeKey.delete(deliveredKey); replaceWake({ ...wake, status: 'cancelled' });
      if (!(await persist())) {
        if (!removals.isRemoved(sessionId)) { wakes = [...wakes, wake]; if (previousDelivered) recordDeliveredEvents(deliveredByWakeKey, deliveredKey, previousDelivered); }
        return refusal(503, `Glimmervoid could not save the change, so wake ${wakeId} is still set`);
      }
      recheckAtById.delete(wakeId); noteAlarmsMayHaveChanged(); armTimer(); announce(sessionId); tellSessionOfLostWake(findLiveSession(sessionId), 'cancelled');
      return { status: 200, body: { ok: true, cancelled: wakeId } };
    });
  }

  async function cancelForOperator(sessionId: string, wakeId: string): Promise<string | null> {
    const reply = await cancel(sessionId, wakeId, 'operator');
    if (reply.body.ok) return null;
    announce(sessionId); return reply.body.error;
  }

  function scheduleAtLimitReset(session: Session, fireAt: number, text: string): Promise<string | null> {
    return removals.track(session.id, async () => {
      await store.load(); const pendingResetWake = pendingWakesOf(session.id).find((wake) => wake.origin === 'limit-reset');
      if (pendingResetWake?.nextFireAt === fireAt) return null;
      if (pendingResetWake) replaceWake({ ...pendingResetWake, status: 'cancelled' });
      const reply = await addWake(session, { schedule: { kind: 'at', fireAt }, setAt: now(), nextFireAt: fireAt }, text, 'limit-reset');
      if (reply.body.ok) return null;
      if (pendingResetWake) wakes = [...wakes, pendingResetWake];
      return reply.body.error;
    });
  }

  async function list(session: Session): Promise<AgentReplyOf<'wake'>> {
    await store.load();
    return { status: 200, body: { ok: true, wakes: pendingViewsOf(session.id), timezone: clock.timezone() } };
  }

  async function handleAgent(session: Session, request: AgentWakeRequest, caller: AgentWakeCaller = {}): Promise<AgentReplyOf<'wake'>> {
    if (request.sub === 'sources') return { status: 200, body: { ok: true, sources: wakeSources?.listSources() ?? [] } };
    if (request.sub === 'read') { await store.load(); return readWakeEventsReply(session.id, request.wake, wakes, deliveredByWakeKey); }
    if (request.sub === 'on') return scheduleOnSource(session, request, caller);
    if (request.sub === 'list') return list(session);
    if (request.sub === 'cancel') return cancel(session.id, request.wake, 'agent');
    return schedule(session, request.sub, request.when, request.text, caller);
  }

  async function start(): Promise<void> {
    await store.load();
    armTimer();
    if (!removals.isLoaded() && filePath !== null) unrefTimer(setTimeoutFn(() => void start(), WAKE_RECHECK_MS));
  }

  return { alarms, cancelForOperator, handleAgent, scheduleAtLimitReset, onAlarm: evaluateSoon, onAlarmsMayHaveChanged, noteBudgetHoldReleased, hasPendingWake: (sessionId: string) => pendingWakesOf(sessionId).length > 0, pendingWakesBySession, start, watchSession };
}

type WakeWiring = ReturnType<typeof createWakeWiring>;

export { createPackWakeSourcePort, createWakeWiring };
export type { WakeSourcePort, WakeWiring };
