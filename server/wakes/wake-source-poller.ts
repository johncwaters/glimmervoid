import type { Session } from '../../session/sessions.ts';
import type { AgentWakeRequest, DeliveredWakeEntry, SourceWakeSchedule, Wake, WakeSourceInfo } from '../../shared/contracts/wakes.ts';
import type { PackJob, PackJobWake, PackOnDisk } from '../../shared/contracts/pack.ts';
import { STATES } from '../../shared/states.ts';
import { errorMessage } from '../../shared/text.ts';
import type { AgentRefusalReply, AgentReplyOf } from '../core/agent-api-core.ts';
import { advanceSourcePoll, applySourcePoll, approvedPackWakeSources, formatWakeEventsRead, rateLimitHoldUntil, unrecoverableSessionCause, WAKE_RECHECK_MS } from '../core/wake-core.ts';
import type { WakeFailureCause, WakeLimits } from '../core/wake-core.ts';
import { readLauncherEvents } from '../packs/core/launcher-events-core.ts';
import { packJobsOf } from '../packs/core/pack-core.ts';
import type { PackJobRun, PackJobRunner } from '../packs/pack-command.ts';
import type { PackStore } from '../packs/pack-store.ts';

export interface WakeSourcePort {
  listSources(): WakeSourceInfo[];
  findSource(packName: string, jobId: string): { pack: PackOnDisk; job: PackJob; wake: PackJobWake } | null;
  runSource(pack: PackOnDisk, job: PackJob, input: unknown): Promise<PackJobRun>;
}

export type DeliveredSourceEvents = DeliveredWakeEntry;

export function wakeKeyOf(sessionId: string, wakeId: string): string {
  return JSON.stringify([sessionId, wakeId]);
}

function sourceRefusal(status: number, error: string): AgentRefusalReply {
  return { status, body: { ok: false, error } };
}

export function createPackWakeSourcePort(packStore: Pick<PackStore, 'packsInUse' | 'packInUse'>, packJobs: Pick<PackJobRunner, 'runOnce'>): WakeSourcePort {
  return {
    listSources: () => approvedPackWakeSources(packStore.packsInUse()),
    findSource: (packName, jobId) => {
      const pack = packStore.packInUse(packName);
      const job = pack ? packJobsOf(pack).find((candidate) => candidate.id === jobId) : undefined;
      return pack && job?.wake ? { pack, job, wake: job.wake } : null;
    },
    runSource: (pack, job, input) => packJobs.runOnce(pack, job, { input }),
  };
}

export function buildSourceWakeSchedule(found: { pack: PackOnDisk; job: PackJob; wake: PackJobWake }, request: Extract<AgentWakeRequest, { sub: 'on' }>): SourceWakeSchedule {
  return {
    kind: 'source',
    pack: found.pack.header.name,
    job: found.job.id,
    ...(request.input === undefined ? {} : { input: request.input }),
    once: request.once === true,
    intervalSeconds: found.wake.intervalSeconds,
    seeded: false,
    seenEventIds: [],
    pendingEvents: [],
    lastDeliveredEvents: [],
  };
}

export function readWakeEventsReply(sessionId: string, wakeId: string, wakes: readonly Wake[], deliveredByKey: ReadonlyMap<string, DeliveredSourceEvents>): AgentReplyOf<'wake'> {
  const delivered = deliveredByKey.get(wakeKeyOf(sessionId, wakeId));
  if (delivered && delivered.events.length > 0) {
    return { status: 200, body: { ok: true, wake: wakeId, source: delivered.source, events: delivered.events, text: formatWakeEventsRead(delivered.source, delivered.events) } };
  }
  const matching = wakes.find((wake) => wake.sessionId === sessionId && wake.id === wakeId && wake.schedule.kind === 'source');
  if (matching?.schedule.kind === 'source' && matching.schedule.lastDeliveredEvents.length > 0) {
    const source = `${matching.schedule.pack}/${matching.schedule.job}`;
    return { status: 200, body: { ok: true, wake: wakeId, source, events: matching.schedule.lastDeliveredEvents, text: formatWakeEventsRead(source, matching.schedule.lastDeliveredEvents) } };
  }
  if (matching?.status === 'pending' && matching.schedule.kind === 'source' && matching.schedule.pendingEvents.length > 0) {
    const source = `${matching.schedule.pack}/${matching.schedule.job}`;
    return { status: 200, body: { ok: true, wake: wakeId, source, events: matching.schedule.pendingEvents, text: formatWakeEventsRead(source, matching.schedule.pendingEvents) } };
  }
  if (matching?.status === 'pending') return sourceRefusal(404, `wake ${wakeId} has no delivered events yet`);
  return sourceRefusal(404, `this session has no pack wake ${wakeId}; glimmervoid wake list shows pending wakes`);
}

interface SourcePollDeps {
  wakeSources: WakeSourcePort | null;
  activeWakeIds: Set<string>;
  recheckAtById: Map<string, number>;
  limits: WakeLimits;
  pendingWakeById: (wakeId: string) => Wake | undefined;
  failWake: (wake: Wake, session: Session, cause: WakeFailureCause) => void;
  settleWake: (wake: Wake, settled: Wake, options?: { shouldPersist?: boolean }) => void;
  evaluateSoon: () => void;
  armTimer: () => void;
  now: () => number;
  logger: Pick<Console, 'warn'>;
}

function advanceOrExpireSource(stillPending: Wake, nextSchedule: SourceWakeSchedule, deps: SourcePollDeps, shouldPersist: boolean): void {
  const advanced = advanceSourcePoll(stillPending, nextSchedule, deps.now(), deps.limits);
  deps.settleWake(stillPending, advanced, { shouldPersist: shouldPersist || advanced.status !== 'pending' });
  deps.armTimer();
}

function rescheduleFailedPoll(wakeId: string, reason: string, deps: SourcePollDeps): void {
  const stillPending = deps.pendingWakeById(wakeId);
  if (stillPending?.schedule.kind !== 'source') { deps.evaluateSoon(); return; }
  deps.logger.warn(`[wakes] source ${stillPending.schedule.pack}/${stillPending.schedule.job} for wake ${wakeId} ${reason}`);
  advanceOrExpireSource(stillPending, stillPending.schedule, deps, false);
}

function settlePolledSource(wakeId: string, session: Session, run: PackJobRun, deps: SourcePollDeps): void {
  const stillPending = deps.pendingWakeById(wakeId);
  if (stillPending?.schedule.kind !== 'source') { deps.evaluateSoon(); return; }
  if (!deps.wakeSources?.findSource(stillPending.schedule.pack, stillPending.schedule.job)) { deps.failWake(stillPending, session, 'source-removed'); return; }
  if (!run.ok) { rescheduleFailedPoll(wakeId, run.error, deps); return; }
  const parsed = readLauncherEvents(run.output);
  if (!parsed.ok) { rescheduleFailedPoll(wakeId, parsed.error, deps); return; }
  if (parsed.unusableCount > 0) deps.logger.warn(`[wakes] source ${stillPending.schedule.pack}/${stillPending.schedule.job} printed ${parsed.unusableCount} unusable events`);
  if (parsed.events.length === 0 && parsed.unusableCount > 0) { rescheduleFailedPoll(wakeId, 'printed only unusable events', deps); return; }
  const polled = applySourcePoll(stillPending.schedule, parsed.events);
  if (polled.shouldDeliver) {
    deps.settleWake(stillPending, { ...stillPending, schedule: polled.nextSchedule, nextFireAt: deps.now() });
    deps.evaluateSoon();
    return;
  }
  advanceOrExpireSource(stillPending, polled.nextSchedule, deps, polled.didStateChange);
}

async function runSourcePoll(wake: Wake, session: Session, deps: SourcePollDeps): Promise<void> {
  if (wake.schedule.kind !== 'source') return;
  const found = deps.wakeSources?.findSource(wake.schedule.pack, wake.schedule.job) ?? null;
  if (!found || !deps.wakeSources) { deps.failWake(wake, session, 'source-removed'); return; }
  deps.activeWakeIds.add(wake.id);
  let run: PackJobRun;
  try {
    run = await deps.wakeSources.runSource(found.pack, found.job, { wakeId: wake.id, sessionId: wake.sessionId, input: wake.schedule.input ?? null });
  } catch (error) {
    rescheduleFailedPoll(wake.id, `threw: ${errorMessage(error)}`, deps);
    return;
  } finally {
    deps.activeWakeIds.delete(wake.id);
  }
  settlePolledSource(wake.id, session, run, deps);
}

function isSessionDeliverableForPoll(session: Session, nowMs: number): boolean {
  const rateLimitResetsAtMs = session.isWaitingOnRateLimit ? session._usageLimit?.resetsAtMs ?? null : null;
  const isRateLimitReady = session.isWaitingOnRateLimit && rateLimitResetsAtMs !== null && rateLimitResetsAtMs <= nowMs;
  return isRateLimitReady || session.isBetweenTurns() || session.state === STATES.DORMANT || session.state === STATES.DONE;
}

export function maybePollDueSource(wake: Wake, session: Session, deps: SourcePollDeps): boolean {
  if (wake.schedule.kind !== 'source') return false;
  const hasSource = Boolean(deps.wakeSources?.findSource(wake.schedule.pack, wake.schedule.job));
  if (!hasSource) { deps.failWake(wake, session, 'source-removed'); return true; }
  if (wake.schedule.pendingEvents.length > 0) return false;
  const cause = unrecoverableSessionCause(session.state, Boolean(session._resumeSessionId), session.parent !== null);
  if (cause !== null) { deps.failWake(wake, session, cause); return true; }
  const nowMs = deps.now();
  const rateLimitResetsAtMs = session.isWaitingOnRateLimit ? session._usageLimit?.resetsAtMs ?? null : null;
  const holdUntil = rateLimitHoldUntil({ nowMs, isWaitingOnRateLimit: session.isWaitingOnRateLimit, rateLimitResetsAtMs });
  if (holdUntil !== null) { deps.recheckAtById.set(wake.id, holdUntil); return true; }
  if (wake.schedule.seeded && !isSessionDeliverableForPoll(session, nowMs)) {
    deps.recheckAtById.set(wake.id, nowMs + WAKE_RECHECK_MS);
    return true;
  }
  runSourcePoll(wake, session, deps).catch((error: unknown) => deps.logger.warn(`[wakes] source poll for ${wake.id} threw: ${errorMessage(error)}`));
  return true;
}
