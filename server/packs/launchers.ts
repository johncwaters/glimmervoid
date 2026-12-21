import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clock } from '../../shared/clock.ts';
import type { PackLauncher } from '../../shared/contracts/pack.ts';
import type { Alarm } from '../../shared/contracts/watcher-link.ts';
import type { PackSessionStart } from '../../shared/contracts/pack-launch.ts';
import { sanitizeSessionName } from '../../shared/session-naming.ts';
import { errorMessage } from '../../shared/text.ts';
import { DEFAULT_AGENT_ID } from '../../session/adapters/index.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import { DEFAULT_WAKE_LIMITS, nextCronFireAt } from '../core/wake-core.ts';
import { decideScheduledFire, isRepositoryProject, launcherAddSession, missedFireAt, resolveLauncherProject } from './core/launcher-core.ts';
import { packLaunchers } from './core/pack-core.ts';
import type { LauncherProjectResolution } from './core/pack-core.ts';
import type { ProjectOrigin } from './core/launcher-core.ts';
import type { ScheduledPackEntry, ScheduledPackJob, ScheduledPackLauncher } from './core/pack-core.ts';
import { createLauncherEvents, eventLauncherKeyOf } from './launcher-events.ts';
import type { LauncherStart } from './launcher-events.ts';
import { createLauncherRuns } from './launcher-runs.ts';
import type { PackJobRun } from './pack-command.ts';
import type { createPackStore } from './pack-store.ts';

type PackStore = ReturnType<typeof createPackStore>;
type LaunchRequest = ReturnType<typeof launcherAddSession>;
type LaunchOutcome = { ok: true; request: LaunchRequest } | { ok: false; error: string };
type CliSessionInput = {
  project: string;
  prompt: string;
  name?: string;
  agent?: string;
  skipsPermissionsByDefault: boolean;
};
type UnattendedRun = {
  pack: string;
  launcher: PackLauncher;
  lateByMs: number;
  isStillDue: (approved: PackLauncher) => boolean;
  promptOf: (prompt: string) => string;
  saveBeforeStart?: () => Promise<boolean>;
};
type SessionStarter = (request: LaunchRequest) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>;

const LONGEST_SCHEDULE_TIMER_MS = 24 * 60 * 60 * 1000;
const RUNS_READ_RETRY_MS = 60 * 1000;

function scheduledIdOf(scheduled: ScheduledPackEntry): string {
  return scheduled.kind === 'job' ? `job:${scheduled.job.id}` : scheduled.launcher.id;
}

function isCatchingUp(scheduled: ScheduledPackEntry): boolean {
  return (scheduled.kind === 'job' ? scheduled.job.catchUp : scheduled.launcher.catchUp) === true;
}

function alarmIdOf(fireKey: string): string {
  return `pack:${crypto.createHash('sha256').update(fireKey).digest('hex').slice(0, 24)}`;
}

function fireKeyOf(scheduled: ScheduledPackEntry, timezone: string): string {
  return JSON.stringify([scheduled.pack, scheduledIdOf(scheduled), scheduled.schedule, timezone]);
}

export function createPackLaunchers({
  packStore, projectPaths, originUrl, operatorSaneYolo, onResolved, log,
  runsPath, isSessionLive, liveSessionNames, maxScheduledSessions, timezone, runJob = async () => null, budgetHoldReason = () => null, now = clock.nowMs, setTimeoutFn = DEFAULT_TIMER_FNS.setTimeoutFn, clearTimeoutFn = DEFAULT_TIMER_FNS.clearTimeoutFn,
}: {
  packStore: PackStore;
  projectPaths: () => readonly string[];
  originUrl: (projectPath: string) => Promise<string | null>;
  operatorSaneYolo: () => boolean;
  onResolved: () => void;
  log: { warn: (message: string) => void };
  runsPath: string | null;
  isSessionLive: (sessionId: string) => boolean;
  liveSessionNames: () => readonly string[];
  maxScheduledSessions: () => number;
  timezone: () => string;
  runJob?: (job: ScheduledPackJob) => Promise<PackJobRun | null>;
  budgetHoldReason?: () => string | null | Promise<string | null>;
  now?: () => number;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
}) {
  let projectOrigins: readonly ProjectOrigin[] = [];
  let existingFolders: ReadonlySet<string> = new Set();
  let refreshes: Promise<void> = Promise.resolve();
  let startSession: SessionStarter | null = null;
  let scheduleTimer: TimerHandle | null = null;
  const nextFireAtByKey = new Map<string, number>();
  const firingKeys = new Set<string>();
  const runningJobKeys = new Set<string>();
  let areRunsLoaded = false;
  let unattendedStarts: Promise<LauncherStart> = Promise.resolve({ ok: true });
  const runs = createLauncherRuns({
    runsPath, isSessionLive, log,
    scheduledFireKeys: () => {
      const zone = timezone();
      return new Set(packStore.scheduledEntriesInUse().map((entry) => fireKeyOf(entry, zone)));
    },
    eventLauncherKeys: () => new Set(packStore.scheduledEntriesInUse().flatMap((entry) => (entry.kind === 'job'
      ? launchersOnJob(entry.pack, entry.job.id).map((launcher) => eventLauncherKeyOf(entry.pack, launcher.id, entry.job.id))
      : []))),
  });
  const alarmListeners = new Set<() => void>();
  let announcedAlarmsDigest = '[]';

  const resolve = (project: string) => resolveLauncherProject(project, projectOrigins, existingFolders);

  async function existingFoldersOf(projects: readonly string[]): Promise<Set<string>> {
    const folders = projects.filter((project) => !isRepositoryProject(project));
    const found = await Promise.all(folders.map((folder) => fs.promises.stat(folder).then((stats) => stats.isDirectory(), () => false)));
    return new Set(folders.filter((_folder, index) => found[index]));
  }

  async function originOfRepository(projectPath: string): Promise<string | null> {
    const hasGitFolder = await fs.promises.stat(path.join(projectPath, '.git')).then(() => true, () => false);
    return hasGitFolder ? originUrl(projectPath).catch(() => null) : null;
  }

  async function projectOriginsNow(): Promise<ProjectOrigin[]> {
    const paths = [...new Set(projectPaths())];
    const origins = await Promise.all(paths.map((projectPath) => originOfRepository(projectPath)));
    return paths.map((projectPath, index) => ({ path: path.resolve(projectPath), originUrl: origins[index] ?? null }));
  }

  async function refreshNow(): Promise<void> {
    const projects = packStore.launcherProjectsInUse();
    projectOrigins = projects.some(isRepositoryProject) ? await projectOriginsNow() : [];
    existingFolders = await existingFoldersOf(projects);
    packStore.setLauncherResolver(resolve);
    onResolved();
    armSchedule();
  }

  function refresh(): Promise<void> {
    refreshes = refreshes.then(refreshNow).catch((error: unknown) => log.warn(`[packs] could not match launcher projects: ${errorMessage(error)}`));
    return refreshes;
  }

  async function resolveFresh(project: string) {
    const cached = resolve(project);
    if (cached.ok) return cached;
    await refresh();
    return resolve(project);
  }

  async function launchRequest(packName: string, launcherId: string, sessionNames: readonly string[]): Promise<LaunchOutcome> {
    const approved = packStore.launcherInUse(packName, launcherId);
    if (!approved) return { ok: false, error: `No approved launcher ${launcherId} in pack ${packName}` };
    const resolution = await resolveFresh(approved.launcher.project);
    if (!resolution.ok) return { ok: false, error: `${approved.launcher.label} cannot start: ${resolution.reason}` };
    return {
      ok: true,
      request: launcherAddSession({ launcher: approved.launcher, sessions: approved.sessions, projectPath: resolution.path, sessionNames, operatorSaneYolo: operatorSaneYolo() }),
    };
  }

  async function resolvePanelProject(project: string): Promise<LauncherProjectResolution> {
    if (!isRepositoryProject(project)) return resolveLauncherProject(project, [], await existingFoldersOf([project]));
    const cached = resolve(project);
    if (cached.ok) return cached;
    return resolveLauncherProject(project, await projectOriginsNow(), existingFolders);
  }

  async function panelSessionRequest(packName: string, panelId: string, start: PackSessionStart, sessionNames: readonly string[]): Promise<LaunchOutcome> {
    const approved = packStore.panelInUse(packName, panelId);
    if (!approved?.panel.acts.includes('sessions')) return { ok: false, error: `No approved panel ${panelId} in pack ${packName} lists sessions under acts` };
    const resolution = await resolvePanelProject(start.project);
    if (!resolution.ok) return { ok: false, error: `${approved.panel.label} cannot start a session: ${resolution.reason}` };
    const launcher = { ...start, label: start.name ?? approved.panel.label };
    return {
      ok: true,
      request: launcherAddSession({ launcher, sessions: approved.sessions, projectPath: resolution.path, sessionNames, operatorSaneYolo: operatorSaneYolo() }),
    };
  }

  async function cliSessionRequest(input: CliSessionInput, sessionNames: readonly string[]): Promise<LaunchOutcome> {
    const resolution = await resolvePanelProject(input.project);
    if (!resolution.ok) return { ok: false, error: resolution.reason };
    const label = input.name?.trim() || sanitizeSessionName(path.basename(resolution.path)) || 'session';
    const agent = (input.agent?.trim() || DEFAULT_AGENT_ID) as PackLauncher['agent'];
    return {
      ok: true,
      request: launcherAddSession({
        launcher: { label, agent, prompt: input.prompt },
        sessions: { dangerouslySkipPermissions: input.skipsPermissionsByDefault },
        projectPath: resolution.path,
        sessionNames,
        operatorSaneYolo: operatorSaneYolo(),
      }),
    };
  }

  async function startCliSession(input: CliSessionInput): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }> {
    if (!startSession) return { ok: false, error: 'Glimmervoid is still starting up' };
    const holdReason = await budgetHoldReason();
    if (holdReason !== null) return { ok: false, error: holdReason };
    const outcome = await cliSessionRequest(input, liveSessionNames());
    if (!outcome.ok) return outcome;
    return startSession(outcome.request);
  }

  function panelMaySend(packName: string, panelId: string): boolean {
    return packStore.panelInUse(packName, panelId)?.panel.acts.includes('sessions') ?? false;
  }

  function liveScheduledSessionCount(): number {
    return [...runs.sessionIdByRunKey.values()].filter(isSessionLive).length;
  }

  function skipReasonOf(decision: Exclude<ReturnType<typeof decideScheduledFire>, 'start'>, resolution: LauncherProjectResolution, lateByMs: number): string {
    switch (decision) {
      case 'skip-missed': return `it came due ${Math.round(lateByMs / 60000)} minutes late, as after the host slept, so it is skipped as missed`;
      case 'skip-unresolved': return resolution.ok ? 'its project matches nothing' : resolution.reason;
      case 'skip-cap': return `${maxScheduledSessions()} scheduled sessions are already live (packScheduledSessionsMax)`;
      case 'skip-running': return 'its last session is still open';
    }
  }

  async function startUnattendedNow({ pack, launcher, lateByMs, isStillDue, promptOf, saveBeforeStart = async () => true }: UnattendedRun): Promise<LauncherStart> {
    if (!startSession) return { ok: false, reason: 'Glimmervoid is still starting up', isWaiting: false };
    const runKey = JSON.stringify([pack, launcher.id]);
    const previousSessionId = runs.sessionIdByRunKey.get(runKey);
    const resolution = await resolveFresh(launcher.project);
    const decision = decideScheduledFire({
      lateByMs,
      missedGraceMs: DEFAULT_WAKE_LIMITS.missedGraceMs,
      isCatchUp: launcher.catchUp === true,
      isProjectResolved: resolution.ok,
      isPreviousRunLive: previousSessionId !== undefined && isSessionLive(previousSessionId),
      liveScheduledCount: liveScheduledSessionCount(),
      maxScheduledSessions: maxScheduledSessions(),
    });
    if (decision !== 'start') return { ok: false, reason: skipReasonOf(decision, resolution, lateByMs), isWaiting: decision === 'skip-running' };
    if (!resolution.ok) return { ok: false, reason: resolution.reason, isWaiting: false };
    const approved = packStore.launcherInUse(pack, launcher.id);
    if (!approved || !isStillDue(approved.launcher)) return { ok: false, reason: 'the pack changed since it came due', isWaiting: false };
    const holdReason = await budgetHoldReason();
    if (holdReason !== null) return { ok: false, reason: holdReason, isWaiting: false };
    const request = launcherAddSession({
      launcher: { ...approved.launcher, prompt: promptOf(approved.launcher.prompt) }, sessions: approved.sessions,
      projectPath: resolution.path, sessionNames: liveSessionNames(), operatorSaneYolo: operatorSaneYolo(),
    });
    if (!await saveBeforeStart()) return { ok: false, reason: 'its events could not be saved, so a restart would start it again', isWaiting: false };
    const started = await startSession(request);
    if (!started.ok) return { ok: false, reason: `it did not start: ${started.error}`, isWaiting: false };
    runs.sessionIdByRunKey.set(runKey, started.sessionId);
    await runs.save(runKey);
    return { ok: true };
  }

  function startUnattended(run: UnattendedRun): Promise<LauncherStart> {
    unattendedStarts = unattendedStarts
      .then(() => startUnattendedNow(run))
      .catch((error: unknown) => ({ ok: false, reason: errorMessage(error), isWaiting: false }));
    return unattendedStarts;
  }

  async function fireScheduled(scheduled: ScheduledPackLauncher, zone: string, lateByMs: number): Promise<void> {
    if (!startSession) return;
    if (!await runs.load()) return;
    const { pack, launcher } = scheduled;
    runs.lastFiredAtByFireKey.set(fireKeyOf(scheduled, zone), now());
    const isFireTimeSaved = await runs.save();
    if (!isFireTimeSaved && launcher.catchUp === true) {
      log.warn(`[packs] skipped the scheduled run of ${launcher.label} in pack ${pack}: its fire time could not be saved, so a restart would run it again`);
      return;
    }
    const started = await startUnattended({ pack, launcher, lateByMs, isStillDue: (approved) => approved.schedule === scheduled.schedule, promptOf: (prompt) => prompt });
    if (!started.ok && !started.isWaiting) log.warn(`[packs] skipped the scheduled run of ${launcher.label} in pack ${pack}: ${started.reason}`);
  }

  function launchersOnJob(packName: string, jobId: string): PackLauncher[] {
    const pack = packStore.packInUse(packName);
    return pack === null ? [] : packLaunchers(pack).filter((launcher) => launcher.startsOnJob === jobId);
  }

  const launcherEvents = createLauncherEvents({
    runs, log,
    launchersOnJob,
    startLauncher: ({ pack, launcher }, steps) => startUnattended({ pack, launcher, lateByMs: 0, isStillDue: (approved) => approved.startsOnJob === launcher.startsOnJob, ...steps }),
  });

  async function fireJob(scheduled: ScheduledPackJob, zone: string, lateByMs: number): Promise<void> {
    if (!await runs.load()) return;
    runs.lastFiredAtByFireKey.set(fireKeyOf(scheduled, zone), now());
    const isFireTimeSaved = await runs.save();
    if (!isFireTimeSaved && scheduled.job.catchUp === true) {
      log.warn(`[packs] skipped the scheduled run of job ${scheduled.job.label} in pack ${scheduled.pack}: its fire time could not be saved, so a restart would run it again`);
      return;
    }
    const decision = decideScheduledFire({
      lateByMs, missedGraceMs: DEFAULT_WAKE_LIMITS.missedGraceMs, isCatchUp: scheduled.job.catchUp === true,
      isProjectResolved: true, isPreviousRunLive: false, liveScheduledCount: 0, maxScheduledSessions: 1,
    });
    if (decision === 'skip-missed') log.warn(`[packs] skipped the scheduled run of job ${scheduled.job.label} in pack ${scheduled.pack}: it came due ${Math.round(lateByMs / 60000)} minutes late, as after the host slept, so it is skipped as missed`);
    if (decision !== 'start') return;
    const runKey = JSON.stringify([scheduled.pack, scheduledIdOf(scheduled)]);
    if (runningJobKeys.has(runKey)) {
      log.warn(`[packs] skipped the scheduled run of job ${scheduled.job.label} in pack ${scheduled.pack}: its last run is still going`);
      return;
    }
    runningJobKeys.add(runKey);
    void runJob(scheduled)
      .then((outcome) => launcherEvents.onJobRun(scheduled, outcome))
      .catch((error: unknown) => log.warn(`[packs] the scheduled run of job ${scheduled.job.label} failed: ${errorMessage(error)}`))
      .finally(() => runningJobKeys.delete(runKey));
  }

  function fireDue(scheduled: ScheduledPackEntry, zone: string, lateByMs: number): Promise<void> {
    return scheduled.kind === 'job' ? fireJob(scheduled, zone, lateByMs) : fireScheduled(scheduled, zone, lateByMs);
  }

  function scheduledLabelOf(scheduled: ScheduledPackEntry): string {
    return scheduled.kind === 'job' ? `job ${scheduled.job.label}` : scheduled.launcher.label;
  }

  async function fireDueLaunchers(): Promise<void> {
    scheduleTimer = null;
    const firedAt = now();
    const zone = timezone();
    const due = packStore.scheduledEntriesInUse().flatMap((scheduled) => {
      const fireAt = nextFireAtByKey.get(fireKeyOf(scheduled, zone));
      return fireAt !== undefined && fireAt <= firedAt ? [{ scheduled, lateByMs: firedAt - fireAt }] : [];
    });
    for (const { scheduled } of due) {
      nextFireAtByKey.delete(fireKeyOf(scheduled, zone));
      firingKeys.add(fireKeyOf(scheduled, zone));
    }
    for (const { scheduled, lateByMs } of due) {
      await fireDue(scheduled, zone, lateByMs).catch((error: unknown) => log.warn(`[packs] the scheduled run of ${scheduledLabelOf(scheduled)} failed: ${errorMessage(error)}`));
      firingKeys.delete(fireKeyOf(scheduled, zone));
    }
    armSchedule();
  }

  function armSchedule(): void {
    if (scheduleTimer) clearTimeoutFn(scheduleTimer);
    scheduleTimer = null;
    if (!startSession) return;
    const zone = timezone();
    const scheduled = packStore.scheduledEntriesInUse();
    const currentKeys = new Set(scheduled.map((entry) => fireKeyOf(entry, zone)));
    for (const key of nextFireAtByKey.keys()) {
      if (!currentKeys.has(key)) nextFireAtByKey.delete(key);
    }
    const armedAt = now();
    for (const entry of scheduled) {
      const key = fireKeyOf(entry, zone);
      if (nextFireAtByKey.has(key) || firingKeys.has(key)) continue;
      if (isCatchingUp(entry) && !areRunsLoaded) continue;
      const missedAt = isCatchingUp(entry) ? missedRunOf(entry, zone, armedAt) : null;
      const fireAt = missedAt ?? nextCronFireAt(entry.schedule, zone, armedAt);
      if (fireAt !== null) nextFireAtByKey.set(key, fireAt);
    }
    noteAlarmsMayHaveChanged();
    if (nextFireAtByKey.size === 0) return;
    const delayMs = Math.min(Math.max(0, Math.min(...nextFireAtByKey.values()) - armedAt), LONGEST_SCHEDULE_TIMER_MS);
    scheduleTimer = unrefTimer(setTimeoutFn(() => fireDueLaunchers(), delayMs));
  }

  function missedRunOf(entry: ScheduledPackEntry, zone: string, armedAt: number): number | null {
    const fireKey = fireKeyOf(entry, zone);
    const lastFiredAtMs = runs.lastFiredAtByFireKey.get(fireKey);
    if (lastFiredAtMs === undefined) {
      runs.lastFiredAtByFireKey.set(fireKey, armedAt);
      void runs.save();
      return null;
    }
    return missedFireAt({ lastFiredAtMs, nowMs: armedAt, nextFireAfter: (afterMs) => nextCronFireAt(entry.schedule, zone, afterMs) });
  }

  function alarms(): Alarm[] {
    return [...nextFireAtByKey].map(([fireKey, fireAt]) => ({ id: alarmIdOf(fireKey), at: new Date(fireAt).toISOString() }));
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

  function attachSessionStarter(starter: SessionStarter): void {
    startSession = starter;
    armSchedule();
    settleRunsLoad();
  }

  function settleRunsLoad(): void {
    void runs.load().then((isLoaded) => {
      if (!isLoaded) {
        unrefTimer(setTimeoutFn(settleRunsLoad, RUNS_READ_RETRY_MS));
        return;
      }
      areRunsLoaded = true;
      armSchedule();
    });
  }

  function stop(): Promise<void> {
    if (scheduleTimer) clearTimeoutFn(scheduleTimer);
    scheduleTimer = null;
    return runs.settled();
  }

  return { refresh, launchRequest, panelSessionRequest, cliSessionRequest, startCliSession, panelMaySend, attachSessionStarter, alarms, onAlarm: armSchedule, onAlarmsMayHaveChanged, stop };
}

export type PackLaunchers = ReturnType<typeof createPackLaunchers>;
