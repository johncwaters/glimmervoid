import type { LauncherEvent, PackLauncher } from '../../shared/contracts/pack.ts';
import type { PackJobRun } from './pack-command.ts';
import type { ScheduledPackJob } from './core/pack-core.ts';
import { eventsForOneSession, promptWithEvents, readLauncherEvents, rememberedEventIds, unseenEvents } from './core/launcher-events-core.ts';
import type { LauncherRuns } from './launcher-runs.ts';

type EventLauncher = { pack: string; launcher: PackLauncher };
type EventPoll = { jobId: string; sourceDigest: string; printed: readonly LauncherEvent[] };
export type LauncherStart = { ok: true } | { ok: false; reason: string; isWaiting: boolean };

export function eventLauncherKeyOf(pack: string, launcherId: string, jobId: string): string {
  return JSON.stringify([pack, launcherId, jobId]);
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
      await runs.save();
      return;
    }
    const events = eventsForOneSession(unseenEvents(seen.eventIds, printed));
    if (events.length === 0) return;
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

  async function onJobRun({ pack, job }: ScheduledPackJob, run: PackJobRun | null): Promise<void> {
    if (run === null || !run.ok) return;
    const launchers = launchersOnJob(pack, job.id);
    if (launchers.length === 0) return;
    const read = readLauncherEvents(run.output);
    if (!read.ok) {
      log.warn(`[packs] job ${job.label} in pack ${pack} ${read.error}`);
      return;
    }
    if (read.unusableCount > 0) log.warn(`[packs] job ${job.label} in pack ${pack} printed ${read.unusableCount} events without a usable id and title, which are left out`);
    if (!await runs.load()) return;
    for (const launcher of launchers) await startForEvents({ pack, launcher }, { jobId: job.id, sourceDigest: run.sourceDigest, printed: read.events });
  }

  return { onJobRun };
}
