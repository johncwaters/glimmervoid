import type { PackLauncher } from '../../shared/contracts/pack.ts';
import { errorMessage } from '../../shared/text.ts';
import type { FinishedRuns } from '../control/finished-run.ts';
import { DEFAULT_WAKE_LIMITS } from '../core/wake-core.ts';
import { decideScheduledFire, launcherAddSession } from './core/launcher-core.ts';
import { launcherRunKeyOf } from './core/launcher-status-core.ts';
import type { LauncherProjectResolution } from './core/pack-core.ts';
import type { LauncherStart } from './launcher-events.ts';
import type { LauncherRuns } from './launcher-runs.ts';
import type { createPackStore } from './pack-store.ts';

type LaunchRequest = ReturnType<typeof launcherAddSession>;
export type SessionStarter = (request: LaunchRequest) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>;

type UnattendedRun = {
  pack: string;
  launcher: PackLauncher;
  lateByMs: number;
  isStillDue: (approved: PackLauncher) => boolean;
  promptOf: (prompt: string) => string;
  saveBeforeStart?: () => Promise<boolean>;
};

interface UnattendedStartsDeps {
  packStore: Pick<ReturnType<typeof createPackStore>, 'launcherInUse'>;
  runs: LauncherRuns;
  resolveFresh: (project: string) => Promise<LauncherProjectResolution>;
  budgetHoldReason: () => string | null | Promise<string | null>;
  isSessionLive: (sessionId: string) => boolean;
  liveSessionNames: () => readonly string[];
  maxScheduledSessions: () => number;
  operatorSaneYolo: () => boolean;
  log: { warn: (message: string) => void };
}

type AttachedSessions = { startSession: SessionStarter; finishedRuns: FinishedRuns };
type PreparedRun = { request: LaunchRequest; previousSessionId: string | null };

const LAST_SESSION_OPEN = { reason: 'its last session is still open', isWaiting: true };
export const NO_FINISHED_RUNS: FinishedRuns = { findRefusal: async () => LAST_SESSION_OPEN, close: async () => LAST_SESSION_OPEN };

function refused(reason: string): LauncherStart & { ok: false } {
  return { ok: false, reason, isWaiting: false };
}

function skipReasonOf(decision: Exclude<ReturnType<typeof decideScheduledFire>, 'start'>, resolution: LauncherProjectResolution, lateByMs: number, maxScheduledSessions: number): string {
  switch (decision) {
    case 'skip-missed': return `it came due ${Math.round(lateByMs / 60000)} minutes late, as after the host slept, so it is skipped as missed`;
    case 'skip-unresolved': return resolution.ok ? 'its project matches nothing' : resolution.reason;
    case 'skip-cap': return `${maxScheduledSessions} scheduled sessions are already live (packScheduledSessionsMax)`;
  }
}

async function prepareRun(run: UnattendedRun, finishedRuns: FinishedRuns, deps: UnattendedStartsDeps): Promise<PreparedRun | (LauncherStart & { ok: false })> {
  const { pack, launcher, lateByMs } = run;
  const resolution = await deps.resolveFresh(launcher.project);
  const holdReason = await deps.budgetHoldReason();
  if (holdReason !== null) return refused(holdReason);
  const liveSessionIds = [...deps.runs.sessionIdByRunKey.values()].filter(deps.isSessionLive);
  const previousSessionId = liveSessionIds.find((sessionId) => sessionId === deps.runs.sessionIdByRunKey.get(launcherRunKeyOf(pack, launcher.id))) ?? null;
  const maxScheduledSessions = deps.maxScheduledSessions();
  const decision = decideScheduledFire({
    lateByMs, missedGraceMs: DEFAULT_WAKE_LIMITS.missedGraceMs, isCatchUp: launcher.catchUp === true, isProjectResolved: resolution.ok,
    liveScheduledCount: liveSessionIds.length - (previousSessionId === null ? 0 : 1), maxScheduledSessions,
  });
  if (decision !== 'start') return refused(skipReasonOf(decision, resolution, lateByMs, maxScheduledSessions));
  const inUse = previousSessionId === null ? null : await finishedRuns.findRefusal(previousSessionId);
  if (inUse !== null) return { ok: false, ...inUse };
  if (!resolution.ok) return refused(resolution.reason);
  const approved = deps.packStore.launcherInUse(pack, launcher.id);
  if (!approved || !run.isStillDue(approved.launcher)) return refused('the pack changed since it came due');
  const request = launcherAddSession({
    launcher: { ...approved.launcher, prompt: run.promptOf(approved.launcher.prompt) }, sessions: approved.sessions,
    projectPath: resolution.path, sessionNames: deps.liveSessionNames(), operatorSaneYolo: deps.operatorSaneYolo(),
  });
  return { request, previousSessionId };
}

async function startRun(run: UnattendedRun, { startSession, finishedRuns }: AttachedSessions, deps: UnattendedStartsDeps): Promise<LauncherStart> {
  const prepared = await prepareRun(run, finishedRuns, deps);
  if ('ok' in prepared) return prepared;
  const { request, previousSessionId } = prepared;
  if (run.saveBeforeStart && !await run.saveBeforeStart()) return refused('its events could not be saved, so a restart would start it again');
  const started = await startSession(request);
  if (!started.ok) return refused(`it did not start: ${started.error}`);
  const runKey = launcherRunKeyOf(run.pack, run.launcher.id);
  deps.runs.sessionIdByRunKey.set(runKey, started.sessionId);
  await deps.runs.save(runKey);
  const keptOpen = previousSessionId === null ? null : await finishedRuns.close(previousSessionId);
  if (keptOpen !== null) deps.log.warn(`[packs] ${run.launcher.label} in pack ${run.pack} started a new session and left the last one open: ${keptOpen.reason}`);
  return { ok: true };
}

function lastRunOf(started: LauncherStart): { isOk: boolean; note: string } {
  return started.ok ? { isOk: true, note: 'started a session' } : { isOk: started.isWaiting, note: `skipped, ${started.reason}` };
}

export function createUnattendedStarts(deps: UnattendedStartsDeps) {
  let attached: AttachedSessions | null = null;
  let starts: Promise<LauncherStart> = Promise.resolve({ ok: true });

  function startUnattended(run: UnattendedRun): Promise<LauncherStart> {
    starts = starts
      .then(() => (attached === null ? refused('Glimmervoid is still starting up') : startRun(run, attached, deps)))
      .catch((error: unknown) => refused(errorMessage(error)))
      .then(async (started) => {
        await deps.runs.noteLastRun(launcherRunKeyOf(run.pack, run.launcher.id), lastRunOf(started));
        return started;
      });
    return starts;
  }

  async function skip({ pack, launcher }: Pick<UnattendedRun, 'pack' | 'launcher'>, reason: string): Promise<void> {
    deps.log.warn(`[packs] skipped the scheduled run of ${launcher.label} in pack ${pack}: ${reason}`);
    await deps.runs.noteLastRun(launcherRunKeyOf(pack, launcher.id), lastRunOf(refused(reason)));
  }

  return { startUnattended, skip, attach: (sessions: AttachedSessions) => { attached = sessions; } };
}
