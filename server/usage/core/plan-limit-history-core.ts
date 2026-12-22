import type { RateLimitWindow, RateLimitWindows } from './usage-statusline-core.ts';

const HOUR_MS = 60 * 60 * 1000;
const FIVE_HOUR_LENGTH_MS = 5 * HOUR_MS;
const SEVEN_DAY_LENGTH_MS = 7 * 24 * HOUR_MS;
const SAME_RESET_TOLERANCE_MS = 5 * 60 * 1000;
const POINTS_PER_WINDOW = 100;

function windowWithHistory(previous: RateLimitWindow | null | undefined, next: RateLimitWindow | null, atMs: number, lengthMs: number): RateLimitWindow | null {
  if (!next || next.pct === null || next.resetsAtMs === null) return next;
  const { pct, resetsAtMs } = next;
  const isSameWindow = typeof previous?.resetsAtMs === 'number' && Math.abs(previous.resetsAtMs - resetsAtMs) <= SAME_RESET_TOLERANCE_MS;
  const startsAtMs = resetsAtMs - lengthMs;
  const keptPoints = (isSameWindow ? previous.history ?? [] : []).filter(([pointAtMs]) => pointAtMs >= startsAtMs && pointAtMs < atMs);
  const beforeLast = keptPoints.at(-2);
  const last = keptPoints.at(-1);
  const isLastTooClose = beforeLast !== undefined && last !== undefined && last[0] - beforeLast[0] < lengthMs / POINTS_PER_WINDOW;
  const spacedPoints = isLastTooClose ? keptPoints.slice(0, -1) : keptPoints;
  return { ...next, history: [...spacedPoints, [atMs, pct]] };
}

type WindowPair = Pick<RateLimitWindows, 'fiveHour' | 'sevenDay'>;

function windowPairWithHistory(previous: WindowPair | null | undefined, next: WindowPair, atMs: number): WindowPair {
  return {
    fiveHour: windowWithHistory(previous?.fiveHour, next.fiveHour, atMs, FIVE_HOUR_LENGTH_MS),
    sevenDay: windowWithHistory(previous?.sevenDay, next.sevenDay, atMs, SEVEN_DAY_LENGTH_MS),
  };
}

function rateLimitsWithHistory(previous: RateLimitWindows | null, next: RateLimitWindows, atMs: number): RateLimitWindows {
  const windows = windowPairWithHistory(previous, next, atMs);
  if (!next.buckets) return windows;
  const previousBucketById = new Map((previous?.buckets ?? []).map((bucket) => [bucket.id, bucket]));
  return { ...windows, buckets: next.buckets.map((bucket) => ({ ...bucket, ...windowPairWithHistory(previousBucketById.get(bucket.id), bucket, atMs) })) };
}

function hasOpenWindow(rateLimits: RateLimitWindows, nowMs: number): boolean {
  return [rateLimits, ...(rateLimits.buckets ?? [])]
    .flatMap(({ fiveHour, sevenDay }) => [fiveHour, sevenDay])
    .some((window) => window !== null && window.resetsAtMs !== null && window.resetsAtMs > nowMs);
}

export { hasOpenWindow, rateLimitsWithHistory };
