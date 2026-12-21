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

function isIdleWindowOver(idleAwakeMs: number): boolean {
  return idleAwakeMs >= IDLE_RESTART_WINDOW_MS;
}

function sleptMsBetweenTicks({ previousTickAt, nowMs, tickMs }: { previousTickAt: number; nowMs: number; tickMs: number }): number {
  return Math.max(0, nowMs - previousTickAt - tickMs);
}

function isHostWake(sleptMs: number): boolean {
  return sleptMs >= HOST_WAKE_THRESHOLD_MS;
}

export { advanceAwakeElapsed, isHostWake, isIdleWindowOver, isNobodyHere, isSessionBusy, sleptMsBetweenTicks };
