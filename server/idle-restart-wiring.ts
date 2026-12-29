import { advanceAwakeElapsed, canRestartKeepingAllSessions, isHostWake, isIdleWindowOver, isNobodyHere, isSessionActiveForRestart, isSessionBusy, sleptMsBetweenTicks } from './core/idle-restart-core.ts';
import type { RestartSafetySession } from './core/idle-restart-core.ts';
import type { SessionState } from '../shared/states.ts';
import { clock } from '../shared/clock.ts';
import { errorMessage } from '../shared/text.ts';

const DEFAULT_TICK_MS = 15_000;

type ImmediateRestartOutcome = 'restarting' | 'waiting-for-idle' | 'not-ready';

interface RestartDispatchCallbacks {
  onDeferred: () => void;
  onFailed: () => void;
}

interface IdleRestartHandle {
  stop(): void;
  requestImmediateRestart(): ImmediateRestartOutcome;
  isImmediateRestartPending(): boolean;
}

interface IdleRestartOptions {
  liveSessions: () => Iterable<{ state: SessionState; hasBackgroundWork: boolean }>;
  openDashboardCount: () => number;
  restartOntoReadyUpdate: (callbacks?: RestartDispatchCallbacks) => boolean;
  restartSafetySessions?: () => readonly RestartSafetySession[];
  hasTerminalKeeper?: () => boolean;
  isImmediateRestartReady?: () => boolean;
  isImmediateRestartSuperseded?: () => boolean;
  restartImmediately?: (callbacks: RestartDispatchCallbacks) => boolean;
  onHostWoke?: () => void;
  now?: () => number;
  tickMs?: number;
  log?: Pick<Console, 'log'>;
}

interface RestartableSession {
  state: SessionState;
  hasBackgroundWork: boolean;
  hasLivePty: boolean;
  isSandboxed: boolean;
  ephemeral: boolean;
  _startPending: Promise<unknown> | null;
  _teardownPending(): boolean;
  _terminal(): { canOutliveServer(): boolean };
}

interface UpdateJournalSnapshot {
  state: string;
  waiting?: unknown;
}

interface BackendIdleRestartOptions {
  allLiveSessions: () => Iterable<RestartableSession>;
  keptSessions: () => Iterable<RestartableSession>;
  openDashboardCount: () => number;
  hasTerminalKeeper: () => boolean;
  isIdleRestartAllowed: () => boolean;
  getUpdateJournal: () => UpdateJournalSnapshot;
  noteRestartRequested: () => void;
  broadcastControlFlushed: (message: { type: 'restarting' }) => Promise<void>;
  requestRestart: () => Promise<void>;
  onHostWoke?: () => void;
  now?: () => number;
  tickMs?: number;
  log?: Pick<Console, 'log' | 'warn'>;
}

function tryImmediateRestart(options: {
  isRestarting: boolean;
  isImmediateRestartReady: () => boolean;
  isImmediateRestartSuperseded: () => boolean;
  restartSafetySessions: () => readonly RestartSafetySession[];
  hasTerminalKeeper: () => boolean;
  restartImmediately: () => boolean;
}): ImmediateRestartOutcome {
  if (options.isRestarting) return 'restarting';
  if (!options.isImmediateRestartReady()) {
    return options.isImmediateRestartSuperseded() ? 'waiting-for-idle' : 'not-ready';
  }
  const verdict = canRestartKeepingAllSessions(options.restartSafetySessions(), options.hasTerminalKeeper());
  if (!verdict.ok) return 'waiting-for-idle';
  return options.restartImmediately() ? 'restarting' : 'not-ready';
}

function dispatchRestart(options: {
  logMessage: string;
  canProceedBeforeRestart?: () => boolean;
  noteRestartRequested: () => void;
  broadcastControlFlushed: (message: { type: 'restarting' }) => Promise<void>;
  requestRestart: () => Promise<void>;
  callbacks?: RestartDispatchCallbacks;
  log: Pick<Console, 'log' | 'warn'>;
}): boolean {
  options.log.log(options.logMessage);
  void options.broadcastControlFlushed({ type: 'restarting' })
    .catch((error: unknown) => options.log.warn(`[update] restarting notice failed before restart: ${errorMessage(error)}`))
    .then(() => {
      if (options.canProceedBeforeRestart && !options.canProceedBeforeRestart()) {
        options.log.log('[update] a blocking session or update change arrived before restart; waiting for idle');
        options.callbacks?.onDeferred();
        return;
      }
      options.noteRestartRequested();
      return options.requestRestart();
    })
    .catch((error: unknown) => {
      options.callbacks?.onFailed();
      options.log.warn(`[update] automatic restart failed: ${errorMessage(error)}`);
    });
  return true;
}

function restartSafetySessionsOf(
  allSessions: Iterable<RestartableSession>,
  keptSessions: Iterable<RestartableSession>,
): RestartSafetySession[] {
  const keptSet = new Set(keptSessions);
  const snapshots: RestartSafetySession[] = [];
  for (const session of allSessions) {
    snapshots.push({
      state: session.state,
      hasLivePty: session.hasLivePty,
      isKeptThroughRestart: keptSet.has(session),
      canOutliveServer: session._terminal().canOutliveServer(),
      isSandboxed: session.isSandboxed,
      isEphemeral: session.ephemeral,
      isTransitioning: session._teardownPending() || session._startPending !== null,
    });
  }
  return snapshots;
}

function isIdleRestartCandidate(
  sessions: readonly { state: SessionState; hasBackgroundWork: boolean }[],
  safetySessions: readonly RestartSafetySession[],
  openDashboardCount: number,
): boolean {
  return !safetySessions.some(isSessionActiveForRestart)
    && !sessions.some(isSessionBusy)
    && isNobodyHere({ sessions, openDashboardCount });
}

function startIdleRestart(options: IdleRestartOptions): IdleRestartHandle {
  const restartSafetySessions = options.restartSafetySessions ?? (() => []);
  const hasTerminalKeeper = options.hasTerminalKeeper ?? (() => false);
  const isImmediateRestartReady = options.isImmediateRestartReady ?? (() => false);
  const isImmediateRestartSuperseded = options.isImmediateRestartSuperseded ?? (() => false);
  const restartImmediately = options.restartImmediately ?? ((callbacks) => options.restartOntoReadyUpdate(callbacks));
  const onHostWoke = options.onHostWoke ?? (() => {});
  const now = options.now ?? clock.nowMs;
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  const log = options.log ?? console;
  let nobodyHereAwakeMs = 0;
  let previousTickAt = now();
  let immediateRestartPending = false;
  let isRestarting = false;
  const dispatchCallbacks: RestartDispatchCallbacks = {
    onDeferred: () => {
      isRestarting = false;
      immediateRestartPending = isImmediateRestartReady() || isImmediateRestartSuperseded();
    },
    onFailed: () => { isRestarting = false; },
  };

  function requestImmediateRestart(): ImmediateRestartOutcome {
    const outcome = tryImmediateRestart({ isRestarting, isImmediateRestartReady, isImmediateRestartSuperseded, restartSafetySessions, hasTerminalKeeper, restartImmediately: () => restartImmediately(dispatchCallbacks) });
    immediateRestartPending = outcome === 'waiting-for-idle';
    if (outcome === 'restarting') isRestarting = true;
    return outcome;
  }

  function tick(): void {
    const nowMs = now();
    const sleptMs = sleptMsBetweenTicks({ previousTickAt, nowMs, tickMs });
    if (isHostWake(sleptMs)) {
      log.log(`[host-wake] this host slept for ${Math.round(sleptMs / 1000)} s; rechecking the watcher link`);
      onHostWoke();
    }
    const sessions = [...options.liveSessions()];
    const canIdleRestart = isIdleRestartCandidate(sessions, restartSafetySessions(), options.openDashboardCount());
    nobodyHereAwakeMs = canIdleRestart ? advanceAwakeElapsed({ awakeElapsedMs: nobodyHereAwakeMs, previousTickAt, nowMs, tickMs }) : 0;
    previousTickAt = nowMs;
    if (immediateRestartPending) {
      requestImmediateRestart();
      return;
    }
    if (isRestarting) return;
    if (isIdleWindowOver(nobodyHereAwakeMs) && options.restartOntoReadyUpdate(dispatchCallbacks)) {
      nobodyHereAwakeMs = 0;
      isRestarting = true;
    }
  }

  const interval = setInterval(tick, tickMs);
  interval.unref();
  return { stop: () => clearInterval(interval), requestImmediateRestart, isImmediateRestartPending: () => immediateRestartPending };
}

function isJournalSupersedingStaged(journal: UpdateJournalSnapshot): boolean {
  return journal.state === 'running' && journal.waiting !== null && journal.waiting !== undefined;
}

function startBackendIdleRestart(options: BackendIdleRestartOptions): IdleRestartHandle {
  const log = options.log ?? console;
  const safetySessions = () => restartSafetySessionsOf(options.allLiveSessions(), options.keptSessions());
  const isUpdateStaged = () => options.getUpdateJournal().state === 'staged';
  const isImmediateSafe = () => isUpdateStaged() && canRestartKeepingAllSessions(safetySessions(), options.hasTerminalKeeper()).ok;
  return startIdleRestart({
    liveSessions: options.allLiveSessions,
    openDashboardCount: options.openDashboardCount,
    restartSafetySessions: safetySessions,
    hasTerminalKeeper: options.hasTerminalKeeper,
    isImmediateRestartReady: isUpdateStaged,
    isImmediateRestartSuperseded: () => isJournalSupersedingStaged(options.getUpdateJournal()),
    restartOntoReadyUpdate: (callbacks) => {
      if (!options.isIdleRestartAllowed() || !isUpdateStaged()) return false;
      return dispatchRestart({
        logMessage: '[update] no session and no open dashboard for 20 awake minutes; restarting onto the ready update',
        noteRestartRequested: options.noteRestartRequested,
        broadcastControlFlushed: options.broadcastControlFlushed,
        requestRestart: options.requestRestart,
        callbacks,
        log,
      });
    },
    restartImmediately: (callbacks) => {
      if (!isUpdateStaged()) return false;
      return dispatchRestart({
        logMessage: '[update] all live sessions are held by terminal-keeper; restarting onto the ready update immediately',
        canProceedBeforeRestart: isImmediateSafe,
        noteRestartRequested: options.noteRestartRequested,
        broadcastControlFlushed: options.broadcastControlFlushed,
        requestRestart: options.requestRestart,
        callbacks,
        log,
      });
    },
    onHostWoke: options.onHostWoke,
    now: options.now,
    tickMs: options.tickMs,
    log,
  });
}

export { startBackendIdleRestart, startIdleRestart };
export type { ImmediateRestartOutcome };
