import { PackLauncherRuns } from '../../shared/contracts/pack.ts';
import type { SeenLauncherEvents } from '../../shared/contracts/pack.ts';
import type { PackLauncherLastRun } from '../../shared/contracts/pack-launch.ts';
import { errorMessage } from '../../shared/text.ts';
import { loadJsonStateFile, loadedJsonValue, writeTextAtomic } from '../json-file.ts';

const LAST_RUN_NOTE_MAX_CHARS = 300;

function addMissing<Value>(target: Map<string, Value>, loaded: Readonly<Record<string, Value>>): void {
  for (const [key, value] of Object.entries(loaded)) {
    if (!target.has(key)) target.set(key, value);
  }
}

interface LauncherRunsDeps {
  runsPath: string | null;
  isSessionLive: (sessionId: string) => boolean;
  scheduledFireKeys: () => ReadonlySet<string>;
  eventLauncherKeys: () => ReadonlySet<string>;
  automaticRunKeys: () => ReadonlySet<string>;
  now: () => number;
  onLastRun: () => void;
  log: { warn: (message: string) => void };
}

export function createLauncherRuns({ runsPath, isSessionLive, scheduledFireKeys, eventLauncherKeys, automaticRunKeys, now, onLastRun, log }: LauncherRunsDeps) {
  const sessionIdByRunKey = new Map<string, string>();
  const lastFiredAtByFireKey = new Map<string, number>();
  const seenEventsByKey = new Map<string, SeenLauncherEvents>();
  const lastRunByRunKey = new Map<string, PackLauncherLastRun>();
  let runsLoad: Promise<boolean> | null = null;
  let runWrites: Promise<void> = Promise.resolve();

  async function readRuns(filePath: string): Promise<boolean> {
    const outcome = await loadJsonStateFile({ filePath, parse: (raw) => PackLauncherRuns.safeParse(raw).data ?? null });
    if (outcome.status === 'unreadable') {
      runsLoad = null;
      log.warn(`[packs] could not read the scheduled launcher runs from ${filePath}, so scheduled runs wait until it reads: ${errorMessage(outcome.error)}`);
      return false;
    }
    const loaded = loadedJsonValue(outcome);
    addMissing(sessionIdByRunKey, loaded?.sessionIdByRun ?? {});
    addMissing(lastFiredAtByFireKey, loaded?.lastFiredAtByRun ?? {});
    addMissing(seenEventsByKey, loaded?.seenEventsByRun ?? {});
    addMissing(lastRunByRunKey, loaded?.lastRunByRun ?? {});
    return true;
  }

  function load(): Promise<boolean> {
    runsLoad ??= runsPath === null ? Promise.resolve(true) : readRuns(runsPath);
    return runsLoad;
  }

  function savedRuns(startedRunKey: string | null): PackLauncherRuns {
    const fireKeys = scheduledFireKeys();
    const launcherKeys = eventLauncherKeys();
    const runKeys = automaticRunKeys();
    return {
      sessionIdByRun: Object.fromEntries([...sessionIdByRunKey].filter(([runKey, sessionId]) => runKey === startedRunKey || isSessionLive(sessionId))),
      lastFiredAtByRun: Object.fromEntries([...lastFiredAtByFireKey].filter(([fireKey]) => fireKeys.has(fireKey))),
      seenEventsByRun: Object.fromEntries([...seenEventsByKey].filter(([launcherKey]) => launcherKeys.has(launcherKey))),
      lastRunByRun: Object.fromEntries([...lastRunByRunKey].filter(([runKey]) => runKeys.has(runKey))),
    };
  }

  function save(startedRunKey: string | null = null): Promise<boolean> {
    if (runsPath === null) return Promise.resolve(true);
    const text = `${JSON.stringify(savedRuns(startedRunKey), null, 2)}\n`;
    const write = runWrites
      .then(() => writeTextAtomic(runsPath, text, { mkdir: true }))
      .then(() => true, (error: unknown) => {
        log.warn(`[packs] could not save the scheduled launcher runs to ${runsPath}: ${errorMessage(error)}`);
        return false;
      });
    runWrites = write.then(() => {});
    return write;
  }

  async function noteLastRun(runKey: string, { isOk, note }: Pick<PackLauncherLastRun, 'isOk' | 'note'>): Promise<void> {
    lastRunByRunKey.set(runKey, { atMs: now(), isOk, note: note.slice(0, LAST_RUN_NOTE_MAX_CHARS) });
    onLastRun();
    await save(runKey);
  }

  return { load, save, noteLastRun, lastRunByRunKey, settled: () => runWrites, sessionIdByRunKey, lastFiredAtByFireKey, seenEventsByKey };
}

export type LauncherRuns = ReturnType<typeof createLauncherRuns>;
