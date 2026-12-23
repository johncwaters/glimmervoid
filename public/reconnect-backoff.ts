import { nextBackoffMs } from '#shared/backoff.ts';

const BASE_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 30000;

export function nextReconnectDelayMs(attempt: unknown, random: () => number = Math.random) {
  const attemptsSoFar = typeof attempt === 'number' && Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return nextBackoffMs({ attempt: attemptsSoFar + 1, baseMs: BASE_RECONNECT_DELAY_MS, maxMs: MAX_RECONNECT_DELAY_MS, random, jitter: 'half' });
}

export function createReconnectTimer(reconnect: () => void) {
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  function cancel() {
    if (pendingTimer !== null) clearTimeout(pendingTimer);
    pendingTimer = null;
  }

  function retryAfterBackoff() {
    cancel();
    const retryDelayMs = nextReconnectDelayMs(attempt);
    attempt += 1;
    pendingTimer = setTimeout(reconnect, retryDelayMs);
  }

  function restartBackoff() {
    attempt = 0;
  }

  return { cancel, retryAfterBackoff, restartBackoff };
}
