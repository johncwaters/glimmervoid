import type { UsageEntryLike } from './usage-entry-core.ts';
import type { UsageBreakdownRow, UsageDailyVendorRow, UsageRangeRollup, UsageReportRanges } from '../../../shared/contracts/usage-report.ts';
import { numberOr } from '../../../shared/coerce.ts';
import { clock } from '../../../shared/clock.ts';

function vendorOf(entry: { vendor?: unknown } | null | undefined): string {
  const vendor = typeof entry?.vendor === 'string' ? entry.vendor.trim() : '';
  return vendor || 'claude';
}

interface BreakdownAccumulator {
  key: string;
  label: string;
  costUSD: number;
  input: number;
  output: number;
  cacheRead: number;
  sessions: Set<string>;
}

interface RangeAccumulator {
  costUSD: number;
  previousCostUSD: number | null;
  dailyByDay: Map<string, Map<string, number>>;
  byAgent: Map<string, BreakdownAccumulator>;
  byModel: Map<string, BreakdownAccumulator>;
  byProject: Map<string, BreakdownAccumulator>;
  byLane: Map<string, BreakdownAccumulator>;
}

interface HistoryDailyLike {
  day: string;
  costUSD: number;
}

const LANE_OTHER = 'other';

function createRangeAccumulator(): RangeAccumulator {
  return {
    costUSD: 0,
    previousCostUSD: null,
    dailyByDay: new Map(),
    byAgent: new Map(),
    byModel: new Map(),
    byProject: new Map(),
    byLane: new Map(),
  };
}

function addPreviousCost(accumulator: RangeAccumulator, cost: number): void {
  accumulator.previousCostUSD = (accumulator.previousCostUSD ?? 0) + cost;
}

function addBreakdownEntry(
  buckets: Map<string, BreakdownAccumulator>,
  key: string,
  label: string,
  entry: UsageEntryLike,
  sessionKey: string,
): void {
  const bucket = buckets.get(key) ?? {
    key,
    label,
    costUSD: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    sessions: new Set<string>(),
  };
  bucket.costUSD += numberOr(entry.costUSD, 0);
  bucket.input += numberOr(entry.input, 0);
  bucket.output += numberOr(entry.output, 0);
  bucket.cacheRead += numberOr(entry.cacheRead, 0);
  if (sessionKey) bucket.sessions.add(sessionKey);
  buckets.set(key, bucket);
}

function addEntryToRange(
  accumulator: RangeAccumulator,
  entry: UsageEntryLike,
  dayKey: string,
  vendor: string,
  laneByKey: ReadonlyMap<string, string> | null,
): void {
  const cost = numberOr(entry.costUSD, 0);
  accumulator.costUSD += cost;
  const vendorCosts = accumulator.dailyByDay.get(dayKey) ?? new Map<string, number>();
  vendorCosts.set(vendor, (vendorCosts.get(vendor) ?? 0) + cost);
  accumulator.dailyByDay.set(dayKey, vendorCosts);

  const rawSessionId = typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId : '';
  const sessionKey = rawSessionId ? `${vendor}:${rawSessionId}` : '';
  addBreakdownEntry(accumulator.byAgent, vendor, vendor, entry, sessionKey);
  const modelKey = entry.model || '<unknown>';
  addBreakdownEntry(accumulator.byModel, modelKey, modelKey, entry, sessionKey);
  const projectKey = entry.cwd || entry.project || '<unknown>';
  addBreakdownEntry(accumulator.byProject, projectKey, projectKey, entry, sessionKey);
  if (laneByKey) {
    const lane = sessionKey ? (laneByKey.get(sessionKey) ?? LANE_OTHER) : LANE_OTHER;
    addBreakdownEntry(accumulator.byLane, lane, lane, entry, sessionKey);
  }
}

function cacheHitPctOf({ input, cacheRead }: { input: number; cacheRead: number }): number | null {
  const totalInput = input + cacheRead;
  return totalInput > 0 ? Math.round((cacheRead / totalInput) * 100) : null;
}

function serializeBreakdowns(buckets: Map<string, BreakdownAccumulator>): UsageBreakdownRow[] {
  return Array.from(buckets.values())
    .map((bucket) => ({
      key: bucket.key,
      label: bucket.label,
      costUSD: bucket.costUSD,
      input: bucket.input,
      output: bucket.output,
      cacheHitPct: cacheHitPctOf(bucket),
      sessions: bucket.sessions.size,
    }))
    .sort((left, right) => right.costUSD - left.costUSD || (right.input + right.output) - (left.input + left.output) || left.label.localeCompare(right.label));
}

function serializeRangeRollup(
  accumulator: RangeAccumulator,
  dayKeys: readonly string[],
  historyDaySet: ReadonlySet<string>,
  includeLanes: boolean,
): UsageRangeRollup {
  const daily: UsageDailyVendorRow[] = dayKeys.map((day) => {
    const vendorMap = accumulator.dailyByDay.get(day);
    const costByVendor: Record<string, number> = {};
    if (vendorMap) {
      for (const vendor of Array.from(vendorMap.keys()).sort()) {
        const amount = vendorMap.get(vendor);
        if (amount !== undefined && amount > 0) costByVendor[vendor] = amount;
      }
    }
    const row: UsageDailyVendorRow = { day, costByVendor };
    if (historyDaySet.has(day)) row.source = 'history';
    return row;
  });
  return {
    costUSD: accumulator.costUSD,
    previousCostUSD: accumulator.previousCostUSD,
    daily,
    byAgent: serializeBreakdowns(accumulator.byAgent),
    byModel: serializeBreakdowns(accumulator.byModel),
    byProject: serializeBreakdowns(accumulator.byProject),
    byLane: includeLanes ? serializeBreakdowns(accumulator.byLane) : null,
  };
}

function calendarDayKeys(now: number, count: number): string[] {
  const keys: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    keys.push(clock.dayKeyOf(clock.startOfDay(now, offset)));
  }
  return keys;
}

function buildRangeRollups(
  entries: readonly UsageEntryLike[],
  {
    now,
    laneByKey,
    historyDaily,
  }: {
    now: number;
    laneByKey: ReadonlyMap<string, string> | null;
    historyDaily: readonly HistoryDailyLike[];
  },
): UsageReportRanges {
  const todayStartMs = clock.startOfDay(now, 0);
  const prevTodayStartMs = clock.startOfDay(now, 1);
  const weekStartMs = clock.startOfDay(now, 6);
  const prevWeekStartMs = clock.startOfDay(now, 13);
  const monthStartMs = clock.startOfDay(now, 29);
  const prevMonthStartMs = clock.startOfDay(now, 59);

  const today = createRangeAccumulator();
  const week = createRangeAccumulator();
  const month = createRangeAccumulator();
  const liveDays = new Set<string>();

  for (const entry of entries) {
    const ts = entry.timestampMs;
    if (ts < prevMonthStartMs) continue;
    const cost = numberOr(entry.costUSD, 0);
    const vendor = vendorOf(entry);
    const dayKey = clock.dayKeyOf(ts);
    liveDays.add(dayKey);

    if (ts >= todayStartMs) {
      addEntryToRange(today, entry, dayKey, vendor, laneByKey);
    }
    if (ts >= prevTodayStartMs && ts < todayStartMs) addPreviousCost(today, cost);

    if (ts >= weekStartMs) {
      addEntryToRange(week, entry, dayKey, vendor, laneByKey);
    }
    if (ts >= prevWeekStartMs && ts < weekStartMs) addPreviousCost(week, cost);

    if (ts >= monthStartMs) {
      addEntryToRange(month, entry, dayKey, vendor, laneByKey);
    }
    if (ts >= prevMonthStartMs && ts < monthStartMs) addPreviousCost(month, cost);
  }

  const todayDayKey = clock.dayKeyOf(todayStartMs);
  const prevTodayDayKey = clock.dayKeyOf(prevTodayStartMs);
  const weekDayKeys = calendarDayKeys(now, 7);
  const prevWeekStartKey = clock.dayKeyOf(prevWeekStartMs);
  const monthDayKeys = calendarDayKeys(now, 30);
  const prevMonthStartKey = clock.dayKeyOf(prevMonthStartMs);
  const weekStartKey = weekDayKeys[0];
  const monthStartKey = monthDayKeys[0];
  const historyDaySet = new Set<string>();

  for (const row of historyDaily) {
    if (liveDays.has(row.day)) continue;
    const cost = numberOr(row.costUSD, 0);
    if (cost <= 0) continue;
    if (row.day === todayDayKey) {
      today.dailyByDay.set(row.day, new Map([['claude', cost]]));
      today.costUSD += cost;
      historyDaySet.add(row.day);
    }
    if (row.day === prevTodayDayKey) addPreviousCost(today, cost);
    if (row.day >= weekStartKey && row.day <= todayDayKey) {
      week.dailyByDay.set(row.day, new Map([['claude', cost]]));
      week.costUSD += cost;
      historyDaySet.add(row.day);
    }
    if (row.day >= prevWeekStartKey && row.day < weekStartKey) addPreviousCost(week, cost);
    if (row.day >= monthStartKey && row.day <= todayDayKey) {
      month.dailyByDay.set(row.day, new Map([['claude', cost]]));
      month.costUSD += cost;
      historyDaySet.add(row.day);
    }
    if (row.day >= prevMonthStartKey && row.day < monthStartKey) addPreviousCost(month, cost);
  }

  const includeLanes = laneByKey !== null && laneByKey.size > 0;
  return {
    today: serializeRangeRollup(today, [todayDayKey], historyDaySet, includeLanes),
    week: serializeRangeRollup(week, weekDayKeys, historyDaySet, includeLanes),
    month: serializeRangeRollup(month, monthDayKeys, historyDaySet, includeLanes),
  };
}

export { buildRangeRollups, cacheHitPctOf, vendorOf };
