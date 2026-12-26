import fs from 'node:fs';
import os from 'node:os';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { buildRangeRollups } from './core/usage-aggregate-core.ts';
import { budgetStanding } from './core/usage-budget-core.ts';
import type { BudgetConfig } from './core/usage-budget-core.ts';
import { createBurnRateAccumulator } from './core/usage-burn-rate-core.ts';
import { CODEX_PLAN_LIMIT_ID, codexSessionIdFromPath, mergeCodexRateLimitBuckets } from './core/usage-codex-core.ts';
import type { CodexRateLimitSnapshot } from './core/usage-codex-core.ts';
import { budgetSpendOf, dayWindows, lastEntryMsByVendor, missingModelsOf, rangeEntriesOf, sessionStatsOf, warehouseRecordsOf } from './core/usage-day-sums-core.ts';
import type { DaySum, SessionTarget, SummedDay } from './core/usage-day-sums-core.ts';
import { foldEntryIntoGenerationRollup, foldReplacementIntoGenerationRollup, isWithinGenerationRecencyWindow } from './core/usage-entry-core.ts';
import type { UsageGenerationRollupRow } from './core/usage-entry-core.ts';
import { USAGE_MARKERS_BY_VENDOR, entriesOfLine, newReaderState, readerStateFrom, relativeToRoot, storedReaderStateOf, visitMarkedLines } from './core/usage-ingest-core.ts';
import type { IngestedEntry, ReaderState, UsageVendor } from './core/usage-ingest-core.ts';
import { lookupModelPrice } from './core/usage-pricing-core.ts';
import { daysOfEntriesToKeep, passOutcome, usageStoreKey } from './core/usage-scan-core.ts';
import type { PassOutcome } from './core/usage-scan-core.ts';
import type { BudgetSpend, LiveSessionStats, UsageScanPass, UsageScanReport } from './core/usage-scan-messages-core.ts';
import { mergeWarehouse, pruneWarehouse, warehouseDailyRows, warehouseTokensByDay } from './core/usage-warehouse-core.ts';
import type { WarehouseRecord } from './core/usage-warehouse-core.ts';
import { cwdByConversationOf, listTranscripts, newReadBlock, readWholeLines, scanRootsOf, scopedRootsOf, tailHashOf } from './usage-files.ts';
import type { FileAccess, ListedTranscript, ReadBlock, ReadProgress, RootSettings, ScanRoot, TranscriptFileSystem } from './usage-files.ts';
import { deleteUsageStore, isStoreFailure, isUnreadableStore, openUsageStore } from './usage-store.ts';
import type { PriceOf, UsageStore, UsageStoreFile } from './usage-store.ts';
import { createJsonStateStore } from '../json-file.ts';
import type { LaneLog } from '../lanes/lane-log.ts';
import { createSerialQueue } from '../spawn-gate.ts';
import { clock } from '../../shared/clock.ts';
import { errorMessage } from '../../shared/text.ts';
import type { UsageCoverageRow } from '../../shared/contracts/usage-report.ts';

const PASS_BYTES = 1024 ** 3;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const RANGE_DAYS = 60;
const MAX_STORE_RECOVERIES = 2;

const COVERED_VENDORS: readonly Pick<UsageCoverageRow, 'vendor' | 'limitSource' | 'costSource'>[] = [
  { vendor: 'claude', limitSource: 'statusline', costSource: 'list-price' },
  { vendor: 'codex', limitSource: 'transcript', costSource: 'list-price' },
  { vendor: 'antigravity', limitSource: 'agentstate', costSource: 'list-price' },
];

interface UsageScannerOptions {
  storeFolder: string;
  laneLog: LaneLog;
  priceByModel?: ReadonlyMap<string, Record<string, unknown>>;
  retainDays?: number;
  extraProjectsDirs?: string[];
  vendors?: { codex: boolean; antigravity: boolean };
  warehousePath?: string | null;
  warehouseRetainDays?: number;
  budget?: BudgetConfig;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fileSystem?: TranscriptFileSystem;
}

interface UsageScanner {
  runPass(request?: { scopeDirs?: readonly string[] | null }): Promise<UsageScanPass>;
  buildReport(request?: { laneByKey?: ReadonlyMap<string, string> | null }): Promise<UsageScanReport>;
  sessionStats(targets: readonly SessionTarget[]): Promise<Map<string, LiveSessionStats>>;
  close(): Promise<void>;
}

interface Warehouse {
  load(): Promise<void>;
  records(): readonly WarehouseRecord[];
  saveDays(store: UsageStore, wholeDays: readonly SummedDay[]): Promise<void>;
}

interface ScanSummary {
  dirs: string[];
  fileCountByVendor: ReadonlyMap<string, number>;
  lastScanAtMs: number | null;
  outcome: PassOutcome | null;
  ioFailures: number;
  resolutionError: string | null;
}

type StoreKind = 'kept' | 'rebuilt' | 'in-memory';

interface Scan {
  storeFile: UsageStoreFile;
  storeKind: StoreKind;
  roots: RootSettings;
  fileSystem: TranscriptFileSystem;
  laneLog: LaneLog;
  priceOf: PriceOf;
  candidateModels: readonly string[];
  keptDays: number;
  budget: BudgetConfig;
  warehouse: Warehouse;
  block: ReadBlock;
  passes: ReturnType<typeof createSerialQueue>;
  store: UsageStore | null;
  isCaughtUp: boolean;
  cwdByConversation: ReadonlyMap<string, string>;
  summary: ScanSummary;
}

interface PassTally {
  newEntries: number;
  bytesRead: number;
  isByteLimited: boolean;
  generationRollup: Map<string, UsageGenerationRollupRow> | null;
  codexLimitById: Map<string, CodexRateLimitSnapshot>;
  codexLimitByIdBySession: Map<string, Map<string, CodexRateLimitSnapshot>>;
}

interface TranscriptPass {
  scan: Scan;
  store: UsageStore;
  access: FileAccess;
  roots: readonly ScanRoot[];
  startedAtMs: number;
  cutoffMs: number;
  tally: PassTally;
}

function cachedPriceOf(priceByModel: ReadonlyMap<string, Record<string, unknown>>): PriceOf {
  const resolvedByModel = new Map<string, ReturnType<PriceOf>>();
  return (model) => {
    const known = resolvedByModel.get(model);
    if (known !== undefined) return known;
    const resolved = lookupModelPrice(priceByModel, model);
    resolvedByModel.set(model, resolved);
    return resolved;
  };
}

function createWarehouse(filePath: string | null, retainDays: number, laneLog: LaneLog): Warehouse {
  let records: WarehouseRecord[] = [];
  const savedSumsByDay = new Map<string, readonly DaySum[]>();
  const pruned = (kept: readonly unknown[]) => pruneWarehouse(kept, { retainDays, todayKey: clock.dayKeyOf(clock.nowMs()) });
  const file = createJsonStateStore<WarehouseRecord[]>({
    name: 'warehouse',
    filePath,
    warn: laneLog.warn,
    parse: (raw) => {
      const rawRecords: unknown = typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'records') : null;
      return Array.isArray(rawRecords) ? pruned(rawRecords) : [];
    },
    adopt: (loadedRecords) => { records = loadedRecords ?? []; },
  });

  async function isSavedWith(changedDays: readonly SummedDay[], ownTokensByDay: ReadonlyMap<string, number>): Promise<boolean> {
    if (changedDays.length === 0) return true;
    records = pruned(mergeWarehouse(records, changedDays.flatMap(warehouseRecordsOf), { ownTokensByDay }));
    return file.write(records, () => `${JSON.stringify({ version: 1, updatedAt: clock.now().toISOString(), records }, null, 2)}\n`);
  }

  async function saveDays(store: UsageStore, wholeDays: readonly SummedDay[]): Promise<void> {
    if (filePath === null) return;
    const usedDays = wholeDays.filter(({ sums }) => sums.length > 0);
    const changedDays = usedDays.filter(({ day, sums }) => savedSumsByDay.get(day.key) !== sums);
    if (!await isSavedWith(changedDays, store.warehouseTokensByDay())) return;
    for (const { day, sums } of changedDays) savedSumsByDay.set(day.key, sums);
    store.saveWarehouseTokensByDay(warehouseTokensByDay(usedDays.flatMap(warehouseRecordsOf)));
  }

  return { load: file.load, records: () => records, saveDays };
}

function newScan({
  storeFolder, laneLog, priceByModel = new Map(), retainDays = 90, extraProjectsDirs = [], vendors = { codex: true, antigravity: true },
  warehousePath = null, warehouseRetainDays = 365, budget = { dailyUsd: null, monthlyUsd: null, pauseAtLimit: false },
  env = process.env, homeDir = os.homedir(), fileSystem = fs,
}: UsageScannerOptions): Scan {
  const roots = { env, homeDir, extraProjectsDirs, vendors };
  const keptDays = daysOfEntriesToKeep({ retainDays, monthlyUsd: budget.monthlyUsd });
  return {
    storeFile: { storeFolder, storeKey: usageStoreKey({ ...roots, keptDays }) },
    storeKind: 'kept',
    roots,
    fileSystem,
    laneLog,
    priceOf: cachedPriceOf(priceByModel),
    candidateModels: [...priceByModel.keys()].filter((name) => /^(claude|gpt|o[134]|gemini)[-.]/i.test(name)),
    keptDays,
    budget,
    warehouse: createWarehouse(warehousePath, warehouseRetainDays, laneLog),
    block: newReadBlock(),
    passes: createSerialQueue(),
    store: null,
    isCaughtUp: false,
    cwdByConversation: new Map(),
    summary: { dirs: [], fileCountByVendor: new Map(), lastScanAtMs: null, outcome: null, ioFailures: 0, resolutionError: null },
  };
}

function summedDaysOf({ keptDays }: Scan, store: UsageStore, nowMs: number): SummedDay[] {
  return dayWindows(nowMs, keptDays + 1).map((day) => ({ day, sums: store.sumsOf(day) }));
}

function budgetSpend({ budget, warehouse }: Scan, summedDays: readonly SummedDay[], nowMs: number): BudgetSpend | null {
  if (budget.dailyUsd === null && budget.monthlyUsd === null) return null;
  return budgetSpendOf({ summedDays, historyDaily: warehouseDailyRows([...warehouse.records()]), todayKey: clock.dayKeyOf(nowMs) });
}

function keepNewest(limitById: Map<string, CodexRateLimitSnapshot>, reading: CodexRateLimitSnapshot): void {
  const limitId = reading.limitId ?? CODEX_PLAN_LIMIT_ID;
  const previous = limitById.get(limitId);
  if (previous && reading.ts < previous.ts) return;
  limitById.set(limitId, reading);
}

function tallyCodexLimits({ store, tally: { codexLimitById, codexLimitByIdBySession } }: TranscriptPass, filePath: string, readings: readonly CodexRateLimitSnapshot[]): void {
  const sessionId = codexSessionIdFromPath(filePath);
  if (readings.length === 0 || sessionId === null) return;
  const limitByIdOfSession = codexLimitByIdBySession.get(sessionId) ?? new Map<string, CodexRateLimitSnapshot>();
  codexLimitByIdBySession.set(sessionId, limitByIdOfSession);
  for (const reading of readings) {
    keepNewest(codexLimitById, reading);
    keepNewest(limitByIdOfSession, reading);
  }
  store.saveCodexRateLimits([...codexLimitById.values()]);
}

function tallyEntry({ scan, store, startedAtMs, tally }: TranscriptPass, entry: IngestedEntry): void {
  const added = store.add(entry);
  if (!added) return;
  if (!added.replaced) tally.newEntries += 1;
  if (!tally.generationRollup || !isWithinGenerationRecencyWindow(entry, startedAtMs)) return;
  const pricedEntry = { ...entry, costUSD: added.costUSD };
  const pricedModelKey = scan.priceOf(entry.model)?.key ?? null;
  if (added.replaced) {
    foldReplacementIntoGenerationRollup(tally.generationRollup, added.replaced, pricedEntry, pricedModelKey);
    return;
  }
  foldEntryIntoGenerationRollup(tally.generationRollup, pricedEntry, pricedModelKey);
}

function resumePointOf({ store, access }: TranscriptPass, file: string): { lineStart: number; state: ReaderState } {
  const position = store.positionOf(file);
  const isReadPartUnchanged = position !== null && tailHashOf(access, file, position.lineStart) === position.tailHash;
  const state = isReadPartUnchanged ? readerStateFrom(position.readerState) : null;
  return position && state ? { lineStart: position.lineStart, state } : { lineStart: 0, state: newReaderState() };
}

function readEntries({ scan, access, roots, cutoffMs }: TranscriptPass, transcript: ListedTranscript, progress: ReadProgress, state: ReaderState): IngestedEntry[] {
  const { vendor, file } = transcript;
  const source = { vendor, filePath: file, relativePath: relativeToRoot(file, roots) };
  const entries: IngestedEntry[] = [];
  for (const { lines, start } of readWholeLines(access, transcript, scan.block, progress)) {
    visitMarkedLines(lines, USAGE_MARKERS_BY_VENDOR[vendor], (line, offset) => {
      entries.push(...entriesOfLine(source, line, start + offset, state).filter(({ timestampMs }) => timestampMs >= cutoffMs));
    });
  }
  return entries;
}

function readTranscript(pass: TranscriptPass, transcript: ListedTranscript): void {
  const { store, access, tally } = pass;
  const { vendor, file, size, mtimeMs } = transcript;
  const { lineStart, state } = resumePointOf(pass, file);
  const progress = { lineStart, isFinished: false };
  const entries = readEntries(pass, transcript, progress, state);
  const tailHash = progress.isFinished ? tailHashOf(access, file, progress.lineStart) : null;
  store.inOneCommit(() => {
    for (const entry of entries) tallyEntry(pass, entry);
    tallyCodexLimits(pass, file, state.codexRateLimits);
    if (tailHash !== null) store.savePosition(file, { size, mtimeMs, lineStart: progress.lineStart, tailHash, readerState: storedReaderStateOf(vendor, state) });
  });
  if (tailHash !== null) tally.bytesRead += progress.lineStart - lineStart;
}

async function readChangedTranscripts(pass: TranscriptPass, transcripts: readonly ListedTranscript[]): Promise<void> {
  const { store, cutoffMs, tally } = pass;
  for (const transcript of transcripts) {
    if (transcript.mtimeMs < cutoffMs) continue;
    const position = store.positionOf(transcript.file);
    if (position?.size === transcript.size && position.mtimeMs === transcript.mtimeMs) continue;
    if (tally.bytesRead >= PASS_BYTES) {
      tally.isByteLimited = true;
      return;
    }
    readTranscript(pass, transcript);
    await yieldToEventLoop();
  }
}

async function passOver(scan: Scan, store: UsageStore, transcripts: readonly ListedTranscript[], { access, roots, isWholeHistory, startedAtMs, cutoffMs }: {
  access: FileAccess;
  roots: readonly ScanRoot[];
  isWholeHistory: boolean;
  startedAtMs: number;
  cutoffMs: number;
}): Promise<PassTally> {
  const tally: PassTally = {
    newEntries: 0,
    bytesRead: 0,
    isByteLimited: false,
    generationRollup: scan.isCaughtUp ? new Map() : null,
    codexLimitById: new Map(),
    codexLimitByIdBySession: new Map(),
  };
  for (const reading of store.codexRateLimits()) keepNewest(tally.codexLimitById, reading);
  await readChangedTranscripts({ scan, store, access, roots, startedAtMs, cutoffMs, tally }, transcripts);
  if (!isWholeHistory || tally.isByteLimited) return tally;
  store.pruneBefore(cutoffMs);
  if (access.ioFailures === 0) store.forgetPositionsExcept(new Set(transcripts.map(({ file }) => file)));
  return tally;
}

function countByVendor(transcripts: readonly ListedTranscript[]): Map<UsageVendor, number> {
  const countOfVendor = new Map<UsageVendor, number>();
  for (const { vendor } of transcripts) countOfVendor.set(vendor, (countOfVendor.get(vendor) ?? 0) + 1);
  return countOfVendor;
}

function fileCountOf({ summary }: Scan): number {
  return [...summary.fileCountByVendor.values()].reduce((total, count) => total + count, 0);
}

async function runPass(scan: Scan, store: UsageStore, scopeDirs: readonly string[] | null): Promise<UsageScanPass> {
  await scan.warehouse.load();
  const startedAtMs = clock.nowMs();
  const cutoffMs = startedAtMs - scan.keptDays * DAY_MS;
  const access: FileAccess = { fileSystem: scan.fileSystem, laneLog: scan.laneLog, ioFailures: 0 };
  const { roots, resolutionError } = await scanRootsOf(access, scan.roots);
  const scopedRoots = scan.isCaughtUp && scopeDirs ? scopedRootsOf(access, scopeDirs, roots) : null;
  const isWholeHistory = scopedRoots === null;
  const transcripts = listTranscripts(access, scopedRoots ?? roots);
  if (isWholeHistory) scan.cwdByConversation = cwdByConversationOf(access, roots);
  const tally = await passOver(scan, store, transcripts, { access, roots, isWholeHistory, startedAtMs, cutoffMs });

  const { ioFailures } = access;
  const outcome = passOutcome({ byteLimited: tally.isByteLimited, ioFailures });
  const wholeHistorySummary = isWholeHistory ? { dirs: roots.map(({ dir }) => dir), fileCountByVendor: countByVendor(transcripts) } : {};
  const finishedAtMs = clock.nowMs();
  scan.summary = { ...scan.summary, ...wholeHistorySummary, lastScanAtMs: finishedAtMs, outcome, ioFailures, resolutionError };
  scan.isCaughtUp ||= outcome === 'complete';
  const summedDays = summedDaysOf(scan, store, finishedAtMs);
  if (isWholeHistory && !tally.isByteLimited) await scan.warehouse.saveDays(store, summedDays.filter(({ day }) => day.startMs >= cutoffMs));
  return {
    outcome,
    files: fileCountOf(scan),
    entries: store.entryCount(),
    newEntries: tally.newEntries,
    ioFailures,
    durationMs: finishedAtMs - startedAtMs,
    codexRateLimits: mergeCodexRateLimitBuckets(tally.codexLimitById),
    codexAccountRateLimits: [...tally.codexLimitByIdBySession].flatMap(([agentSessionId, limitById]) => [...limitById.values()].map((snapshot) => ({ agentSessionId, snapshot }))),
    generationRollup: [...(tally.generationRollup?.values() ?? [])],
    budgetSpend: budgetSpend(scan, summedDays, finishedAtMs),
  };
}

function coverageOf({ summary }: Scan, summedDays: readonly SummedDay[]): UsageCoverageRow[] {
  const lastEntryMs = lastEntryMsByVendor(summedDays);
  return COVERED_VENDORS.map((covered) => ({
    ...covered,
    files: summary.fileCountByVendor.get(covered.vendor) ?? 0,
    lastEntryMs: lastEntryMs.get(covered.vendor) ?? null,
  }));
}

function buildBurnRates(scan: Scan, store: UsageStore) {
  const accumulator = createBurnRateAccumulator();
  store.streamBurnRateSamples((sample) => accumulator.add(sample));
  return accumulator.finish(scan.priceOf, scan.candidateModels);
}

function buildReport(scan: Scan, store: UsageStore, laneByKey: ReadonlyMap<string, string> | null): UsageScanReport {
  const now = clock.nowMs();
  const { budget, summary: { dirs, lastScanAtMs, outcome, ioFailures, resolutionError } } = scan;
  const summedDays = summedDaysOf(scan, store, now);
  const spend = budgetSpend(scan, summedDays, now);
  return {
    ts: now,
    tz: clock.timezone(),
    ranges: buildRangeRollups(rangeEntriesOf(summedDays.slice(-RANGE_DAYS), scan.cwdByConversation), { now, laneByKey, historyDaily: warehouseDailyRows([...scan.warehouse.records()]) }),
    coverage: coverageOf(scan, summedDays),
    budget: spend && { dailyUsd: budget.dailyUsd, monthlyUsd: budget.monthlyUsd, rows: budgetStanding({ budget, ...spend }) },
    burnRates: buildBurnRates(scan, store),
    missingModels: missingModelsOf(summedDays),
    scan: { dirs, files: fileCountOf(scan), entries: store.entryCount(), lastScanAtMs, partial: outcome === 'byte-limited', outcome, ioFailures },
    resolutionError,
  };
}

function openedStore(scan: Scan): UsageStore {
  scan.store ??= openUsageStore({ storeFile: scan.storeKind === 'in-memory' ? null : scan.storeFile, priceOf: scan.priceOf, laneLog: scan.laneLog });
  return scan.store;
}

function closeStore(scan: Scan): void {
  scan.store?.close();
  scan.store = null;
}

function recoverFrom(scan: Scan, error: unknown): void {
  if (scan.storeKind === 'in-memory' || !isStoreFailure(error)) throw error;
  closeStore(scan);
  const isRebuilt = scan.storeKind === 'kept' && isUnreadableStore(error) && deleteUsageStore(scan.storeFile, scan.laneLog);
  scan.storeKind = isRebuilt ? 'rebuilt' : 'in-memory';
  scan.laneLog.warn(isRebuilt ? 'usage store unreadable, reading the transcripts again' : 'usage store unusable, keeping usage in memory until the next start', { error: errorMessage(error) });
  scan.isCaughtUp = false;
  scan.summary = { ...scan.summary, lastScanAtMs: null };
}

async function runPassOnUsableStore(scan: Scan, scopeDirs: readonly string[] | null): Promise<UsageScanPass> {
  for (let recoveries = 0; recoveries < MAX_STORE_RECOVERIES; recoveries += 1) {
    try {
      return await runPass(scan, openedStore(scan), scopeDirs);
    } catch (error) {
      recoverFrom(scan, error);
    }
  }
  return runPass(scan, openedStore(scan), scopeDirs);
}

async function readHistoryIfUnread(scan: Scan): Promise<void> {
  if (scan.summary.lastScanAtMs === null) await runPassOnUsableStore(scan, null);
}

async function answerFromHistory<Answer>(scan: Scan, answerFrom: (store: UsageStore) => Answer): Promise<Answer> {
  if (scan.summary.lastScanAtMs === null) await scan.passes.run(() => readHistoryIfUnread(scan));
  const store = openedStore(scan);
  try {
    return answerFrom(store);
  } catch (error) {
    await scan.passes.run(() => {
      if (scan.store === store) recoverFrom(scan, error);
      return readHistoryIfUnread(scan);
    });
    return answerFrom(openedStore(scan));
  }
}

function sessionStats(scan: Scan, store: UsageStore, targets: readonly SessionTarget[]): Map<string, LiveSessionStats> {
  const nowMs = clock.nowMs();
  return sessionStatsOf(summedDaysOf(scan, store, nowMs), targets, store.costBySessionSince(nowMs - HOUR_MS));
}

function createUsageScanner(options: UsageScannerOptions): UsageScanner {
  const scan = newScan(options);
  return {
    runPass: ({ scopeDirs = null } = {}) => scan.passes.run(() => runPassOnUsableStore(scan, scopeDirs)),
    buildReport: ({ laneByKey = null } = {}) => answerFromHistory(scan, (store) => buildReport(scan, store, laneByKey)),
    sessionStats: (targets) => answerFromHistory(scan, (store) => sessionStats(scan, store, targets)),
    close: () => scan.passes.run(() => closeStore(scan)),
  };
}

export { createUsageScanner };
