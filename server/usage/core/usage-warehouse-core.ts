import type { UsageTotals } from './usage-entry-core.ts';
import { addEntryToTotals, emptyTotals } from './usage-entry-core.ts';
import { numberOr, rawTextOr } from '../../../shared/coerce.ts';

export interface WarehouseRecord {
  day: string;
  model: string;
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  tokens: number;
  costUSD: number;
}

interface RawWarehouseRecord {
  day?: unknown;
  model?: unknown;
  input?: unknown;
  output?: unknown;
  cacheCreate?: unknown;
  cacheRead?: unknown;
  tokens?: unknown;
  costUSD?: unknown;
}

interface WarehouseDailyBucket extends UsageTotals {
  day: string;
  models: Array<{
    key: string;
    model: string;
    tokens: number;
    costUSD: number;
    input: number;
    output: number;
    cacheCreate: number;
    cacheRead: number;
  }>;
}

function warehouseTokensByDay(records: readonly WarehouseRecord[]): Map<string, number> {
  const tokensByDay = new Map<string, number>();
  for (const { day, tokens } of records) tokensByDay.set(day, (tokensByDay.get(day) ?? 0) + tokens);
  return tokensByDay;
}

function mergeWarehouse(
  savedRecords: readonly WarehouseRecord[],
  freshRecords: readonly WarehouseRecord[],
  { ownTokensByDay }: { ownTokensByDay: ReadonlyMap<string, number> },
): WarehouseRecord[] {
  const savedTokensByDay = warehouseTokensByDay(savedRecords);
  const freshTokensByDay = warehouseTokensByDay(freshRecords);
  const isReplacedWhole = (day: string) => {
    const freshTokens = freshTokensByDay.get(day);
    return freshTokens !== undefined && [freshTokens, ownTokensByDay.get(day)].includes(savedTokensByDay.get(day));
  };
  const mergedByKey = new Map(savedRecords.filter(({ day }) => !isReplacedWhole(day)).map((record) => [recordKey(record), record]));
  for (const freshRecord of freshRecords) {
    const savedRecord = mergedByKey.get(recordKey(freshRecord));
    if (savedRecord && savedRecord.tokens > freshRecord.tokens) continue;
    mergedByKey.set(recordKey(freshRecord), freshRecord);
  }
  return [...mergedByKey.values()].sort(compareRecords);
}

function pruneWarehouse(
  records: readonly unknown[] | null | undefined,
  { retainDays, todayKey }: { retainDays?: unknown; todayKey?: unknown } = {},
): WarehouseRecord[] {
  const cutoffDay = cutoffDayKey(todayKey, retainDays);
  const normalized = (records || [])
    .map(normalizeRecord)
    .filter((record): record is WarehouseRecord => record !== null);

  if (!cutoffDay) return normalized.sort(compareRecords);
  return normalized.filter((record) => record.day >= cutoffDay).sort(compareRecords);
}

function warehouseDailyRows(records: Array<RawWarehouseRecord | null | undefined> | null | undefined): WarehouseDailyBucket[] {
  const dailyByDay = new Map<string, WarehouseDailyBucket>();
  for (const rawRecord of records || []) {
    const record = normalizeRecord(rawRecord);
    if (!record) continue;
    const bucket = dailyByDay.get(record.day) || newDailyBucket(record.day);
    addRecordToDailyBucket(bucket, record);
    dailyByDay.set(record.day, bucket);
  }
  return Array.from(dailyByDay.values()).sort((a, b) => a.day.localeCompare(b.day));
}

function normalizeRecord(record: unknown): WarehouseRecord | null {
  if (typeof record !== 'object' || record === null) return null;
  const rawRecord: RawWarehouseRecord = record;
  const day = rawTextOr(rawRecord.day, null);
  const model = rawTextOr(rawRecord.model, null);
  if (!day || !model) return null;
  return {
    day,
    model,
    input: numberOr(rawRecord.input, 0),
    output: numberOr(rawRecord.output, 0),
    cacheCreate: numberOr(rawRecord.cacheCreate, 0),
    cacheRead: numberOr(rawRecord.cacheRead, 0),
    tokens: numberOr(rawRecord.tokens, 0),
    costUSD: numberOr(rawRecord.costUSD, 0),
  };
}

function cutoffDayKey(todayKey: unknown, retainDays: unknown): string | null {
  if (!rawTextOr(todayKey, null)) return null;
  if (typeof retainDays !== 'number' || !Number.isInteger(retainDays) || retainDays < 1) return null;
  const todayMs = Date.parse(`${todayKey}T00:00:00Z`);
  if (!Number.isFinite(todayMs)) return null;
  const cutoffMs = todayMs - (retainDays - 1) * 24 * 60 * 60 * 1000;
  return new Date(cutoffMs).toISOString().slice(0, 10);
}

function addRecordToDailyBucket(bucket: WarehouseDailyBucket, record: WarehouseRecord): void {
  addEntryToTotals(bucket, record, record.tokens);
  bucket.models.push({
    key: record.model,
    model: record.model,
    tokens: record.tokens,
    costUSD: record.costUSD,
    input: record.input,
    output: record.output,
    cacheCreate: record.cacheCreate,
    cacheRead: record.cacheRead,
  });
}

function newDailyBucket(day: string): WarehouseDailyBucket {
  return { day, ...emptyTotals(), models: [] };
}

function recordKey(record: WarehouseRecord): string {
  return `${record.day}\u0000${record.model}`;
}

function compareRecords(a: WarehouseRecord, b: WarehouseRecord): number {
  const dayOrder = a.day.localeCompare(b.day);
  if (dayOrder !== 0) return dayOrder;
  return a.model.localeCompare(b.model);
}

export { mergeWarehouse, pruneWarehouse, warehouseDailyRows, warehouseTokensByDay };
