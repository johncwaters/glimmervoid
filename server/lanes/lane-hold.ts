import { setTimeout } from 'node:timers/promises';
import { nextBackoffMs } from '../../shared/backoff.ts';

const LONGEST_HOLD_MS = 60 * 60 * 1000;
const TIMEOUT_REASON = 'TimeoutError';

function hasTimedOut(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return reason instanceof DOMException && reason.name === TIMEOUT_REASON;
}

function createLaneHold({ baseMs, nowFn }: { baseMs: number; nowFn: () => number }) {
  let failuresInARow = 0;
  let endsAt = Number.NEGATIVE_INFINITY;

  const isHeld = () => nowFn() < endsAt;

  function noteFailure(): void {
    failuresInARow += 1;
    endsAt = nowFn() + nextBackoffMs({ attempt: failuresInARow, baseMs, maxMs: LONGEST_HOLD_MS, jitter: 'none' });
  }

  async function run<Outcome>(signal: AbortSignal, runLane: () => Promise<Outcome>): Promise<Outcome> {
    try {
      const outcome = await runLane();
      if (signal.aborted) return outcome;
      failuresInARow = 0;
      endsAt = Number.NEGATIVE_INFINITY;
      return outcome;
    } catch (error) {
      if (!signal.aborted) noteFailure();
      throw error;
    } finally {
      if (hasTimedOut(signal)) noteFailure();
    }
  }

  async function untilReleased(signal: AbortSignal): Promise<void> {
    while (isHeld()) await setTimeout(endsAt - nowFn(), undefined, { signal, ref: false });
  }

  return { run, isHeld, endsAt: () => endsAt, untilReleased };
}

export { TIMEOUT_REASON, createLaneHold };
