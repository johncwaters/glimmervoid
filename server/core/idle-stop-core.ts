import { KILLABLE_STATES, STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';

function advanceAwakeElapsed({ awakeElapsedMs, previousTickAt, nowMs, tickMs }: {
  awakeElapsedMs: number; previousTickAt: number; nowMs: number; tickMs: number;
}): number {
  return awakeElapsedMs + Math.min(Math.max(0, nowMs - previousTickAt), 2 * tickMs);
}

const IDLE_STOP_WINDOW_MS = 20 * 60_000;
const HOST_WAKE_THRESHOLD_MS = 30_000;
const BUSY_STATES: ReadonlySet<SessionState> = new Set([STATES.INITIALIZING, STATES.STARTING, STATES.RUNNING]);

function isSessionBusy(session: { state: SessionState; hasBackgroundWork: boolean }): boolean {
  return BUSY_STATES.has(session.state) || session.hasBackgroundWork;
}

function isNobodyHere({ sessions, openDashboardCount }: { sessions: readonly { state: SessionState }[]; openDashboardCount: number }): boolean {
  return openDashboardCount === 0 && !sessions.some((session) => KILLABLE_STATES.includes(session.state));
}

function isWakeDueWithinIdleWindow(nextWakeAt: number | null, nowMs: number): boolean {
  return nextWakeAt !== null && nextWakeAt - nowMs <= IDLE_STOP_WINDOW_MS;
}

function nextQuietAwakeMs({ quietAwakeMs, isBusy, previousTickAt, nowMs, tickMs }: {
  quietAwakeMs: number; isBusy: boolean; previousTickAt: number; nowMs: number; tickMs: number;
}): number {
  if (isBusy) return 0;
  return advanceAwakeElapsed({ awakeElapsedMs: quietAwakeMs, previousTickAt, nowMs, tickMs });
}

function isIdleWindowOver(quietAwakeMs: number): boolean {
  return quietAwakeMs >= IDLE_STOP_WINDOW_MS;
}

function sleptMsBetweenTicks({ previousTickAt, nowMs, tickMs }: { previousTickAt: number; nowMs: number; tickMs: number }): number {
  return Math.max(0, nowMs - previousTickAt - tickMs);
}

function isHostWake(sleptMs: number): boolean {
  return sleptMs >= HOST_WAKE_THRESHOLD_MS;
}

export { advanceAwakeElapsed, isHostWake, isIdleWindowOver, isNobodyHere, isSessionBusy, isWakeDueWithinIdleWindow, nextQuietAwakeMs, sleptMsBetweenTicks };
