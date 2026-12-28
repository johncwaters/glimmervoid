import type { Session } from '../../session/sessions.ts';
import type { AgentWakeRequest, SourceWakeSchedule, Wake, WakeSourceEvent, WakeSourceInfo } from '../../shared/contracts/wakes.ts';
import type { PackJob, PackJobWake, PackOnDisk } from '../../shared/contracts/pack.ts';
import { errorMessage } from '../../shared/text.ts';
import type { AgentRefusalReply, AgentReplyOf } from '../core/agent-api-core.ts';
import { applySourcePoll, approvedPackWakeSources, formatWakeEventsRead, unrecoverableSessionCause } from '../core/wake-core.ts';
import type { WakeFailureCause } from '../core/wake-core.ts';
import { readLauncherEvents } from '../packs/core/launcher-events-core.ts';
import { packJobsOf } from '../packs/core/pack-core.ts';
import type { PackJobRun, PackJobRunner } from '../packs/pack-command.ts';
import type { PackStore } from '../packs/pack-store.ts';

export interface WakeSourcePort {
  listSources(): WakeSourceInfo[];
  findSource(packName: string, jobId: string): { pack: PackOnDisk; job: PackJob; wake: PackJobWake } | null;
  runSource(pack: PackOnDisk, job: PackJob, input: unknown): Promise<PackJobRun>;
}

export type DeliveredSourceEvents = { source: string; events: WakeSourceEvent[] };

export function wakeKeyOf(sessionId: string, wakeId: string): string {
  return `${sessionId}:${wakeId}`;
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
  };
}

export function readWakeEventsReply(sessionId: string, wakeId: string, wakes: readonly Wake[], deliveredByKey: ReadonlyMap<string, DeliveredSourceEvents>): AgentReplyOf<'wake'> {
  const pending = wakes.find((wake) => wake.sessionId === sessionId && wake.id === wakeId && wake.schedule.kind === 'source');
  if (pending?.schedule.kind === 'source' && pending.schedule.pendingEvents.length > 0) {
    const source = `${pending.schedule.pack}/${pending.schedule.job}`;
    return { status: 200, body: { ok: true, wake: wakeId, source, events: pending.schedule.pendingEvents, text: formatWakeEventsRead(source, pending.schedule.pendingEvents) } };
  }
  const delivered = deliveredByKey.get(wakeKeyOf(sessionId, wakeId));
  if (delivered) return { status: 200, body: { ok: true, wake: wakeId, source: delivered.source, events: delivered.events, text: formatWakeEventsRead(delivered.source, delivered.events) } };
  if (pending) return sourceRefusal(404, `wake ${wakeId} has no delivered events yet`);
  return sourceRefusal(404, `this session has no pack wake ${wakeId}; glimmervoid wake list shows pending wakes`);
}

export interface SourcePollDeps {
  wakeSources: WakeSourcePort | null;
  activeWakeIds: Set<string>;
  pendingWakeById: (wakeId: string) => Wake | undefined;
  failWake: (wake: Wake, session: Session, cause: WakeFailureCause) => void;
  settleWake: (wake: Wake, settled: Wake) => void;
  evaluateSoon: () => void;
  armTimer: () => void;
  now: () => number;
  logger: Pick<Console, 'warn'>;
}

function pollFailureReason(run: PackJobRun): string | null {
  if (!run.ok) return run.error;
  const parsed = readLauncherEvents(run.output);
  return parsed.ok ? null : parsed.error;
}

function rescheduleFailedPoll(wakeId: string, reason: string, deps: SourcePollDeps): void {
  const stillPending = deps.pendingWakeById(wakeId);
  if (stillPending?.schedule.kind !== 'source') { deps.evaluateSoon(); return; }
  deps.logger.warn(`[wakes] source ${stillPending.schedule.pack}/${stillPending.schedule.job} for wake ${wakeId} ${reason}`);
  deps.settleWake(stillPending, { ...stillPending, nextFireAt: deps.now() + stillPending.schedule.intervalSeconds * 1000 });
  deps.armTimer();
}

function settlePolledSource(wakeId: string, run: PackJobRun, deps: SourcePollDeps): void {
  const failure = pollFailureReason(run);
  if (failure !== null || !run.ok) { rescheduleFailedPoll(wakeId, failure ?? 'failed', deps); return; }
  const stillPending = deps.pendingWakeById(wakeId);
  const parsed = readLauncherEvents(run.output);
  if (stillPending?.schedule.kind !== 'source' || !parsed.ok) { deps.evaluateSoon(); return; }
  const polled = applySourcePoll(stillPending.schedule, parsed.events);
  const nextFireAt = polled.shouldDeliver ? deps.now() : deps.now() + stillPending.schedule.intervalSeconds * 1000;
  deps.settleWake(stillPending, { ...stillPending, schedule: polled.nextSchedule, nextFireAt });
  if (polled.shouldDeliver) { deps.evaluateSoon(); return; }
  deps.armTimer();
}

export async function runSourcePoll(wake: Wake, session: Session, deps: SourcePollDeps): Promise<void> {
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
  settlePolledSource(wake.id, run, deps);
}

export function maybePollDueSource(wake: Wake, session: Session, deps: SourcePollDeps): boolean {
  if (wake.schedule.kind !== 'source' || wake.schedule.pendingEvents.length > 0) return false;
  const cause = unrecoverableSessionCause(session.state, Boolean(session._resumeSessionId), session.parent !== null);
  if (cause !== null) { deps.failWake(wake, session, cause); return true; }
  runSourcePoll(wake, session, deps).catch((error: unknown) => deps.logger.warn(`[wakes] source poll for ${wake.id} threw: ${errorMessage(error)}`));
  return true;
}
