import type { LauncherEvent, PackLauncher } from '../../shared/contracts/pack.ts';
import type { PackJobRun } from './pack-command.ts';
import type { ScheduledPackEntry, ScheduledPackJob } from './core/pack-core.ts';
import { eventsForOneSession, promptWithEvents, readLauncherEvents, rememberedEventIds, unseenEvents } from './core/launcher-events-core.ts';
import { launcherRunKeyOf } from './core/launcher-status-core.ts';
import type { LauncherRuns } from './launcher-runs.ts';

type EventLauncher = { pack: string; launcher: PackLauncher };
type EventPoll = { jobId: string; sourceDigest: string; printed: readonly LauncherEvent[] };
const WATCHING = { isOk: true, note: 'watching for new events' };
export type LauncherStart = { ok: true } | { ok: false; reason: string; isWaiting: boolean };

function eventLauncherKeyOf(pack: string, launcherId: string, jobId: string): string {
  return JSON.stringify([pack, launcherId, jobId]);
}

export function eventLauncherKeysOf(entries: readonly ScheduledPackEntry[], launchersOnJob: (packName: string, jobId: string) => readonly PackLauncher[]): Set<string> {
  return new Set(entries.flatMap((entry) => (entry.kind === 'job' ? launchersOnJob(entry.pack, entry.job.id).map((launcher) => eventLauncherKeyOf(entry.pack, launcher.id, entry.job.id)) : [])));
}

export function createLauncherEvents({ runs, launchersOnJob, startLauncher, log }: {
  runs: LauncherRuns;
  launchersOnJob: (packName: string, jobId: string) => readonly PackLauncher[];
  startLauncher: (target: EventLauncher, steps: { promptOf: (prompt: string) => string; saveBeforeStart: () => Promise<boolean> }) => Promise<LauncherStart>;
  log: { warn: (message: string) => void };
}) {
  async function startForEvents({ pack, launcher }: EventLauncher, { jobId, sourceDigest, printed }: EventPoll): Promise<void> {
    const launcherKey = eventLauncherKeyOf(pack, launcher.id, jobId);
    const seen = runs.seenEventsByKey.get(launcherKey);
    if (seen?.sourceDigest !== sourceDigest) {
      runs.seenEventsByKey.set(launcherKey, { sourceDigest, eventIds: rememberedEventIds({ seenIds: [], printed, handled: printed }) });
      await runs.noteLastRun(launcherRunKeyOf(pack, launcher.id), WATCHING);
      return;
    }
    const events = eventsForOneSession(unseenEvents(seen.eventIds, printed));
    if (events.length === 0) {
      if (runs.lastRunByRunKey.get(launcherRunKeyOf(pack, launcher.id))?.isOk === false) await runs.noteLastRun(launcherRunKeyOf(pack, launcher.id), WATCHING);
      return;
    }
    const saveBeforeStart = () => {
      runs.seenEventsByKey.set(launcherKey, { sourceDigest, eventIds: rememberedEventIds({ seenIds: seen.eventIds, printed, handled: events }) });
      return runs.save();
    };
    const started = await startLauncher({ pack, launcher }, { promptOf: (prompt) => promptWithEvents(prompt, events), saveBeforeStart });
    if (started.ok) return;
    if (runs.seenEventsByKey.get(launcherKey) !== seen) {
      runs.seenEventsByKey.set(launcherKey, seen);
      await runs.save();
    }
    if (!started.isWaiting) log.warn(`[packs] ${launcher.label} in pack ${pack} did not start for ${events.length} new events, which wait for the next run of job ${jobId}: ${started.reason}`);
  }

  async function noteJobFailure({ pack, job }: ScheduledPackJob, error: string): Promise<void> {
    await Promise.all(launchersOnJob(pack, job.id).map((launcher) => runs.noteLastRun(launcherRunKeyOf(pack, launcher.id), { isOk: false, note: `job ${job.label} ${error}` })));
  }

  async function skipJob(scheduled: ScheduledPackJob, reason: string): Promise<void> {
    log.warn(`[packs] skipped the scheduled run of job ${scheduled.job.label} in pack ${scheduled.pack}: ${reason}`);
    await noteJobFailure(scheduled, `skipped, ${reason}`);
  }

  async function onJobRun(scheduled: ScheduledPackJob, run: PackJobRun | null): Promise<void> {
    const { pack, job } = scheduled;
    const launchers = launchersOnJob(pack, job.id);
    if (run === null || launchers.length === 0 || !await runs.load()) return;
    if (!run.ok) {
      await noteJobFailure(scheduled, run.error);
      return;
    }
    const read = readLauncherEvents(run.output);
    if (!read.ok) {
      log.warn(`[packs] job ${job.label} in pack ${pack} ${read.error}`);
      await noteJobFailure(scheduled, read.error);
      return;
    }
    if (read.unusableCount > 0) log.warn(`[packs] job ${job.label} in pack ${pack} printed ${read.unusableCount} events without a usable id and title, which are left out`);
    for (const launcher of launchers) await startForEvents({ pack, launcher }, { jobId: job.id, sourceDigest: run.sourceDigest, printed: read.events });
  }

  return { onJobRun, skipJob };
}
