import { KILLABLE_STATES, STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';

function advanceAwakeElapsed({ awakeElapsedMs, previousTickAt, nowMs, tickMs }: {
  awakeElapsedMs: number; previousTickAt: number; nowMs: number; tickMs: number;
}): number {
  return awakeElapsedMs + Math.min(Math.max(0, nowMs - previousTickAt), 2 * tickMs);
}

const IDLE_RESTART_WINDOW_MS = 20 * 60_000;
const HOST_WAKE_THRESHOLD_MS = 30_000;
const BUSY_STATES: ReadonlySet<SessionState> = new Set([STATES.INITIALIZING, STATES.STARTING, STATES.RUNNING]);

function isSessionBusy(session: { state: SessionState; hasBackgroundWork: boolean }): boolean {
  return BUSY_STATES.has(session.state) || session.hasBackgroundWork;
}

function isNobodyHere({ sessions, openDashboardCount }: { sessions: readonly { state: SessionState }[]; openDashboardCount: number }): boolean {
  return openDashboardCount === 0 && !sessions.some((session) => KILLABLE_STATES.includes(session.state));
}

interface RestartSafetySession {
  state: SessionState;
  hasLivePty: boolean;
  isKeptThroughRestart: boolean;
  canOutliveServer: boolean;
  isSandboxed: boolean;
  isEphemeral: boolean;
  isTransitioning: boolean;
}

type RestartSafetyVerdict = { ok: true } | { ok: false; blockingCount: number };

const EXITED_RESTART_STATES: ReadonlySet<SessionState> = new Set([STATES.DONE, STATES.FAILED]);

function isSessionActiveForRestart(
  session: Pick<RestartSafetySession, 'state' | 'hasLivePty' | 'isTransitioning' | 'isEphemeral' | 'isKeptThroughRestart'>,
): boolean {
  if (KILLABLE_STATES.includes(session.state) || session.hasLivePty || session.isTransitioning) return true;
  return !EXITED_RESTART_STATES.has(session.state) && (session.isEphemeral || !session.isKeptThroughRestart);
}

function isSessionKeeperSafe(session: RestartSafetySession, hasTerminalKeeper: boolean): boolean {
  return hasTerminalKeeper
    && session.isKeptThroughRestart
    && session.canOutliveServer
    && !session.isSandboxed
    && !session.isEphemeral
    && !session.isTransitioning;
}

function canRestartKeepingAllSessions(
  sessions: readonly RestartSafetySession[],
  hasTerminalKeeper: boolean,
): RestartSafetyVerdict {
  let blockingCount = 0;
  for (const session of sessions) {
    if (!isSessionActiveForRestart(session)) continue;
    if (!isSessionKeeperSafe(session, hasTerminalKeeper)) blockingCount += 1;
  }
  return blockingCount === 0 ? { ok: true } : { ok: false, blockingCount };
}

function isIdleWindowOver(idleAwakeMs: number): boolean {
  return idleAwakeMs >= IDLE_RESTART_WINDOW_MS;
}

function sleptMsBetweenTicks({ previousTickAt, nowMs, tickMs }: { previousTickAt: number; nowMs: number; tickMs: number }): number {
  return Math.max(0, nowMs - previousTickAt - tickMs);
}

function isHostWake(sleptMs: number): boolean {
  return sleptMs >= HOST_WAKE_THRESHOLD_MS;
}

export { advanceAwakeElapsed, canRestartKeepingAllSessions, isHostWake, isIdleWindowOver, isNobodyHere, isSessionActiveForRestart, isSessionBusy, sleptMsBetweenTicks };
export type { RestartSafetySession };
