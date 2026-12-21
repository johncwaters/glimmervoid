import { advanceAwakeElapsed, isHostWake, isIdleWindowOver, isNobodyHere, isSessionBusy, sleptMsBetweenTicks } from './core/idle-restart-core.ts';
import type { SessionState } from '../shared/states.ts';
import { clock } from '../shared/clock.ts';

const DEFAULT_TICK_MS = 15_000;

function startIdleRestart({ liveSessions, openDashboardCount, restartOntoReadyUpdate, onHostWoke = () => {}, now = clock.nowMs, tickMs = DEFAULT_TICK_MS, log = console }: {
  liveSessions: () => Iterable<{ state: SessionState; hasBackgroundWork: boolean }>;
  openDashboardCount: () => number;
  restartOntoReadyUpdate: () => boolean;
  onHostWoke?: () => void;
  now?: () => number;
  tickMs?: number;
  log?: Pick<Console, 'log'>;
}): { stop(): void } {
  let nobodyHereAwakeMs = 0;
  let previousTickAt = now();

  function tick(): void {
    const nowMs = now();
    const sleptMs = sleptMsBetweenTicks({ previousTickAt, nowMs, tickMs });
    if (isHostWake(sleptMs)) {
      log.log(`[host-wake] this host slept for ${Math.round(sleptMs / 1000)} s; rechecking the watcher link`);
      onHostWoke();
    }
    const sessions = [...liveSessions()];
    const canRestart = !sessions.some(isSessionBusy) && isNobodyHere({ sessions, openDashboardCount: openDashboardCount() });
    nobodyHereAwakeMs = canRestart ? advanceAwakeElapsed({ awakeElapsedMs: nobodyHereAwakeMs, previousTickAt, nowMs, tickMs }) : 0;
    previousTickAt = nowMs;
    if (isIdleWindowOver(nobodyHereAwakeMs) && restartOntoReadyUpdate()) nobodyHereAwakeMs = 0;
  }

  const interval = setInterval(tick, tickMs);
  interval.unref();
  return { stop: () => clearInterval(interval) };
}

export { startIdleRestart };
