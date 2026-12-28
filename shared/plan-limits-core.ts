const FULL_PERCENT = 100;

export interface PlanLimitWindowLike {
  pct?: unknown;
  resetsAtMs?: unknown;
}

export interface NormalizedLimitWindow {
  pct: number;
  resetsAtMs: number | null;
}

export interface PlanLimitBucketLike {
  label?: string | null;
  fiveHour?: PlanLimitWindowLike | null;
  sevenDay?: PlanLimitWindowLike | null;
}

export interface PlanLimitReadingLike {
  fiveHour?: PlanLimitWindowLike | null;
  sevenDay?: PlanLimitWindowLike | null;
  buckets?: readonly PlanLimitBucketLike[] | null;
}

export interface LimitPool {
  label: string | null;
  fiveHour: NormalizedLimitWindow | null;
  sevenDay: NormalizedLimitWindow | null;
}

export interface LimitVerdict {
  isLimited: boolean;
  untilMs: number | null;
}

export const NOT_LIMITED: LimitVerdict = Object.freeze({ isLimited: false, untilMs: null });

function normalizeWindow(window: PlanLimitWindowLike | null | undefined, nowMs: number): NormalizedLimitWindow | null {
  if (!window || typeof window.pct !== 'number' || !Number.isFinite(window.pct)) return null;
  const resetsAtMs = typeof window.resetsAtMs === 'number' && Number.isFinite(window.resetsAtMs) ? window.resetsAtMs : null;
  if (resetsAtMs !== null && resetsAtMs <= nowMs) return { pct: 0, resetsAtMs: null };
  return { pct: window.pct, resetsAtMs };
}

export function earliestMomentOf(moments: readonly (number | null)[]): number | null {
  const known = moments.filter((moment): moment is number => moment !== null);
  return known.length === 0 ? null : Math.min(...known);
}

export function poolsOfReading(reading: PlanLimitReadingLike | null | undefined, nowMs: number): LimitPool[] {
  if (!reading) return [];
  const rawPools = reading.buckets ?? [{ label: null, fiveHour: reading.fiveHour ?? null, sevenDay: reading.sevenDay ?? null }];
  return rawPools.map((pool) => ({
    label: pool.label ?? null,
    fiveHour: normalizeWindow(pool.fiveHour, nowMs),
    sevenDay: normalizeWindow(pool.sevenDay, nowMs),
  }));
}

function poolVerdict({ fiveHour, sevenDay }: LimitPool): LimitVerdict {
  const fullWindows = [fiveHour, sevenDay].filter((window): window is NormalizedLimitWindow => window !== null && window.pct >= FULL_PERCENT);
  if (fullWindows.length === 0) return NOT_LIMITED;
  const resets = fullWindows.map((window) => window.resetsAtMs).filter((resetsAtMs): resetsAtMs is number => resetsAtMs !== null);
  return { isLimited: true, untilMs: resets.length === fullWindows.length ? Math.max(...resets) : null };
}

export function verdictOfPools(pools: readonly LimitPool[]): LimitVerdict {
  const verdicts = pools.map(poolVerdict);
  if (verdicts.length === 0 || verdicts.some(({ isLimited }) => !isLimited)) return NOT_LIMITED;
  return { isLimited: true, untilMs: earliestMomentOf(verdicts.map(({ untilMs }) => untilMs)) };
}

export function isPlanLimitsExhausted(reading: PlanLimitReadingLike | null | undefined, nowMs: number): boolean {
  return verdictOfPools(poolsOfReading(reading, nowMs)).isLimited;
}
