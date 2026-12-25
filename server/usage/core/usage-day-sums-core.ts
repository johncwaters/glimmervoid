import { addEntryToTotals, emptyTotals, totalTokensOf } from './usage-entry-core.ts';
import type { UsageEntryLike } from './usage-entry-core.ts';
import type { BudgetSpend, LiveSessionStats } from './usage-scan-messages-core.ts';
import type { WarehouseRecord } from './usage-warehouse-core.ts';
import { clock } from '../../../shared/clock.ts';

const UNKNOWN_MODEL = '<unknown>';

interface DayWindow {
  key: string;
  startMs: number;
  endMs: number;
}

interface DaySum {
  vendor: string;
  sessionId: string;
  project: string;
  cwd: string;
  model: string;
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  costUSD: number;
  unpricedEntries: number;
  lastEntryMs: number;
}

interface SummedDay {
  day: DayWindow;
  sums: readonly DaySum[];
}

interface SessionTarget {
  vendor: string;
  sessionId: string;
}

function dayWindows(nowMs: number, count: number): DayWindow[] {
  const dayStarts = Array.from({ length: count + 1 }, (_unused, index) => clock.startOfDay(nowMs, count - 1 - index));
  return dayStarts.slice(0, count).map((startMs, index) => ({ key: clock.dayKeyOf(startMs), startMs, endMs: dayStarts[index + 1] }));
}

function workspaceOf({ vendor, sessionId, project, cwd }: DaySum, cwdByConversation: ReadonlyMap<string, string>): { project: string; cwd: string } {
  const workspace = vendor === 'antigravity' ? cwdByConversation.get(sessionId) : undefined;
  return workspace === undefined ? { project, cwd } : { project: workspace, cwd: workspace };
}

function rangeEntriesOf(summedDays: readonly SummedDay[], cwdByConversation: ReadonlyMap<string, string>): UsageEntryLike[] {
  return summedDays.flatMap(({ day, sums }) => sums.map((sum) => ({ ...sum, ...workspaceOf(sum, cwdByConversation), timestampMs: day.startMs })));
}

function warehouseRecordsOf({ day, sums }: SummedDay): WarehouseRecord[] {
  const recordByModel = new Map<string, WarehouseRecord>();
  for (const sum of sums) {
    const model = sum.model || UNKNOWN_MODEL;
    const record = recordByModel.get(model) ?? { day: day.key, model, ...emptyTotals() };
    addEntryToTotals(record, sum);
    recordByModel.set(model, record);
  }
  return [...recordByModel.values()];
}

function sessionKeyOf({ vendor, sessionId }: SessionTarget): string {
  return `${vendor}:${sessionId}`;
}

function sessionStatsOf(
  summedDays: readonly SummedDay[],
  targets: readonly SessionTarget[],
  lastHourCostByKey: ReadonlyMap<string, number>,
): Map<string, LiveSessionStats> {
  const wantedKeys = new Set(targets.map(sessionKeyOf));
  const statsByKey = new Map<string, LiveSessionStats>();
  for (const sum of summedDays.flatMap(({ sums }) => sums)) {
    const key = sessionKeyOf(sum);
    if (!wantedKeys.has(key)) continue;
    const stats = statsByKey.get(key) ?? { tokens: 0, costUSD: 0, input: 0, cacheRead: 0, vendor: sum.vendor, model: null, lastTs: null, lastHourCostUSD: lastHourCostByKey.get(key) ?? 0 };
    stats.tokens += totalTokensOf(sum);
    stats.costUSD += sum.costUSD;
    stats.input += sum.input;
    stats.cacheRead += sum.cacheRead;
    if (stats.lastTs === null || sum.lastEntryMs >= stats.lastTs) {
      stats.lastTs = sum.lastEntryMs;
      stats.model = sum.model || stats.model;
    }
    statsByKey.set(key, stats);
  }
  return statsByKey;
}

function lastEntryMsByVendor(summedDays: readonly SummedDay[]): Map<string, number> {
  const lastByVendor = new Map<string, number>();
  for (const { vendor, lastEntryMs } of summedDays.flatMap(({ sums }) => sums)) {
    lastByVendor.set(vendor, Math.max(lastEntryMs, lastByVendor.get(vendor) ?? lastEntryMs));
  }
  return lastByVendor;
}

function missingModelsOf(summedDays: readonly SummedDay[]): string[] {
  const unpricedSums = summedDays.flatMap(({ sums }) => sums.filter(({ model, unpricedEntries }) => model !== '' && unpricedEntries > 0));
  return [...new Set(unpricedSums.map(({ model }) => model))].sort();
}

function budgetSpendOf(
  { summedDays, historyDaily, todayKey }: {
    summedDays: readonly SummedDay[];
    historyDaily: readonly { day: string; costUSD: number }[];
    todayKey: string;
  },
): BudgetSpend {
  const liveDays = summedDays
    .filter(({ sums }) => sums.length > 0)
    .map(({ day, sums }) => ({ day: day.key, costUSD: sums.reduce((total, sum) => total + sum.costUSD, 0) }));
  const earliestLiveDay = liveDays[0]?.day ?? null;
  const countedDays = [...historyDaily.filter(({ day }) => earliestLiveDay === null || day < earliestLiveDay), ...liveDays];
  const monthKey = todayKey.slice(0, 7);
  const costOfDays = (isCounted: (day: string) => boolean) => countedDays.reduce((total, { day, costUSD }) => (isCounted(day) ? total + costUSD : total), 0);
  return {
    todayKey,
    monthKey,
    todayUsd: costOfDays((day) => day === todayKey),
    monthUsd: costOfDays((day) => day.startsWith(monthKey)),
  };
}

export { budgetSpendOf, dayWindows, lastEntryMsByVendor, missingModelsOf, rangeEntriesOf, sessionKeyOf, sessionStatsOf, warehouseRecordsOf };
export type { DaySum, DayWindow, SessionTarget, SummedDay };
