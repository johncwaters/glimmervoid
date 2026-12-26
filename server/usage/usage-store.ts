import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { z } from 'zod';

import type { BurnRateSample } from './core/usage-burn-rate-core.ts';
import type { DaySum, DayWindow } from './core/usage-day-sums-core.ts';
import { sessionKeyOf } from './core/usage-day-sums-core.ts';
import { costOfEntry, storedPlaceOf } from './core/usage-ingest-core.ts';
import type { EntryOrigin, IngestedEntry } from './core/usage-ingest-core.ts';
import type { ModelPrice } from './core/usage-pricing-core.ts';
import { CodexRateLimits } from './core/usage-scan-messages-core.ts';
import type { LaneLog } from '../lanes/lane-log.ts';
import { committed, inTransaction, openDatabase } from '../whiteboard/sqlite-files.ts';
import { isRecord, parseJsonOrNull } from '../../shared/coerce.ts';
import { errorCode, errorMessage } from '../../shared/text.ts';

const STORE_FOLDER_MODE = 0o700;
const STORE_FILE_NAME = /\.sqlite(?:-journal|-shm|-wal)?$/;
const UNREADABLE_STORE_CODES = new Set([11, 26]);
const PRIMARY_CODE_MASK = 0xff;
const CODEX_RATE_LIMITS_KEY = 'codex-rate-limits';
const WAREHOUSE_TOKENS_KEY = 'warehouse-tokens-by-day';

const STORE_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  line_start INTEGER NOT NULL,
  tail_hash TEXT NOT NULL,
  reader_state TEXT
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS models (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  price TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS origins (
  id INTEGER PRIMARY KEY,
  vendor TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project TEXT NOT NULL,
  cwd TEXT NOT NULL,
  UNIQUE (vendor, session_id, project, cwd)
) STRICT;
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY,
  identity TEXT NOT NULL UNIQUE,
  message_id TEXT,
  origin_id INTEGER NOT NULL,
  model_id INTEGER NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  input REAL NOT NULL,
  output REAL NOT NULL,
  cache_creation_5m REAL NOT NULL,
  cache_creation_1h REAL NOT NULL,
  cache_create REAL NOT NULL,
  cache_read REAL NOT NULL,
  speed TEXT,
  is_sidechain INTEGER NOT NULL,
  reported_cost REAL,
  cost_usd REAL
) STRICT;
CREATE INDEX IF NOT EXISTS entries_by_message ON entries (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS entries_by_time ON entries (timestamp_ms);
`;

const ENTRY_COLUMNS = [
  'identity', 'message_id', 'origin_id', 'model_id', 'timestamp_ms',
  'input', 'output', 'cache_creation_5m', 'cache_creation_1h', 'cache_create', 'cache_read',
  'speed', 'is_sidechain', 'reported_cost', 'cost_usd',
];
const INSERT_ENTRY = `INSERT INTO entries (${ENTRY_COLUMNS.join(', ')}) VALUES (${ENTRY_COLUMNS.map(() => '?').join(', ')})`;
const REPLACE_ENTRY = `UPDATE entries SET ${ENTRY_COLUMNS.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`;
const SELECT_ENTRY = `
SELECT id, model_id AS modelId, timestamp_ms AS timestampMs, input, output,
  cache_creation_5m AS cacheCreation5m, cache_creation_1h AS cacheCreation1h, cache_create AS cacheCreate, cache_read AS cacheRead,
  speed, is_sidechain AS isSidechain, reported_cost AS reportedCostUSD, cost_usd AS costUSD
FROM entries`;
const SUM_ENTRIES_BY_ORIGIN_AND_MODEL = `
SELECT origins.vendor AS vendor, origins.session_id AS sessionId, origins.project AS project, origins.cwd AS cwd, models.name AS model,
  SUM(input) AS input, SUM(output) AS output, SUM(cache_create) AS cacheCreate, SUM(cache_read) AS cacheRead,
  SUM(COALESCE(cost_usd, 0)) AS costUSD,
  SUM(cost_usd IS NULL AND input + output + cache_create + cache_read > 0) AS unpricedEntries,
  MAX(timestamp_ms) AS lastEntryMs
FROM entries JOIN origins ON origins.id = origin_id JOIN models ON models.id = model_id
WHERE timestamp_ms >= ? AND timestamp_ms < ?
GROUP BY origin_id, model_id`;
const COST_BY_SESSION_SINCE = `
SELECT origins.vendor AS vendor, origins.session_id AS sessionId, SUM(COALESCE(cost_usd, 0)) AS costUSD
FROM entries JOIN origins ON origins.id = origin_id
WHERE timestamp_ms >= ?
GROUP BY origins.vendor, origins.session_id`;
const STREAM_BURN_RATE_SAMPLES = `
SELECT entries.origin_id AS originId, models.name AS model, entries.timestamp_ms AS timestampMs,
  entries.input AS input, entries.output AS output, entries.cache_create AS cacheCreate,
  entries.cache_read AS cacheRead, entries.cost_usd AS costUsd
FROM entries JOIN models ON models.id = entries.model_id
ORDER BY entries.timestamp_ms ASC`;

const StoredEntry = z.object({
  id: z.number(),
  modelId: z.number(),
  timestampMs: z.number(),
  input: z.number(),
  output: z.number(),
  cacheCreation5m: z.number(),
  cacheCreation1h: z.number(),
  cacheCreate: z.number(),
  cacheRead: z.number(),
  speed: z.string().nullable(),
  isSidechain: z.number().transform((flag) => flag === 1),
  reportedCostUSD: z.number().nullable(),
  costUSD: z.number().nullable(),
});
type StoredEntry = z.infer<typeof StoredEntry>;

const FilePosition = z.object({ size: z.number(), mtimeMs: z.number(), lineStart: z.number(), tailHash: z.string(), readerState: z.string().nullable() });
type FilePosition = z.infer<typeof FilePosition>;

const DaySums = z.array(z.object({
  vendor: z.string(),
  sessionId: z.string(),
  project: z.string(),
  cwd: z.string(),
  model: z.string(),
  input: z.number(),
  output: z.number(),
  cacheCreate: z.number(),
  cacheRead: z.number(),
  costUSD: z.number(),
  unpricedEntries: z.number(),
  lastEntryMs: z.number(),
}));
const SessionCosts = z.array(z.object({ vendor: z.string(), sessionId: z.string(), costUSD: z.number() }));
const BurnRateSampleRow = z.object({
  originId: z.number(),
  model: z.string(),
  timestampMs: z.number(),
  input: z.number(),
  output: z.number(),
  cacheCreate: z.number(),
  cacheRead: z.number(),
  costUsd: z.number().nullable(),
});
const ModelRows = z.array(z.object({ id: z.number(), name: z.string(), price: z.string() }));
const IdRow = z.object({ id: z.number() });
const CountRow = z.object({ count: z.number() });
const ValueRow = z.object({ value: z.string() });
const PathRows = z.array(z.object({ path: z.string() }));
const DataVersionRow = z.object({ data_version: z.number() });
const TokensOfDay = z.tuple([z.string(), z.number()]);

interface ResolvedPrice {
  key: string;
  price: ModelPrice;
}

type PriceOf = (model: string) => ResolvedPrice | null;

interface AddedEntry {
  costUSD: number | null;
  replaced: StoredEntry | null;
}

interface UsageStoreFile {
  storeFolder: string;
  storeKey: string;
}

interface UsageStoreSettings {
  storeFile: UsageStoreFile | null;
  priceOf: PriceOf;
  laneLog: LaneLog;
}

interface Connection {
  database: DatabaseSync;
  priceOf: PriceOf;
  entryByIdentity: StatementSync;
  entryByMessage: StatementSync;
  insertEntry: StatementSync;
  replaceEntry: StatementSync;
  addOrigin: StatementSync;
  addModel: StatementSync;
  position: StatementSync;
  savePosition: StatementSync;
  daySums: StatementSync;
  dataVersion: StatementSync;
  seenDataVersion: number;
  originIdByKey: Map<string, number>;
  modelIdByName: Map<string, number>;
  sumsByWindow: Map<string, { day: DayWindow; sums: readonly DaySum[] }>;
}

interface UsageStore {
  inOneCommit(work: () => void): void;
  positionOf(filePath: string): FilePosition | null;
  savePosition(filePath: string, position: FilePosition): void;
  forgetPositionsExcept(listedPaths: ReadonlySet<string>): void;
  add(entry: IngestedEntry): AddedEntry | null;
  pruneBefore(cutoffMs: number): void;
  entryCount(): number;
  sumsOf(day: DayWindow): readonly DaySum[];
  costBySessionSince(startMs: number): Map<string, number>;
  streamBurnRateSamples(visit: (sample: BurnRateSample) => void): void;
  codexRateLimits(): CodexRateLimits[];
  saveCodexRateLimits(readings: readonly CodexRateLimits[]): void;
  warehouseTokensByDay(): Map<string, number>;
  saveWarehouseTokensByDay(tokensByDay: ReadonlyMap<string, number>): void;
  close(): void;
}

function metaValue(database: DatabaseSync, key: string): string | null {
  const row = database.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? ValueRow.parse(row).value : null;
}

function saveMetaValue(database: DatabaseSync, key: string, value: string): void {
  database.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
}

function databasePathOf({ storeFolder, storeKey }: UsageStoreFile): string {
  return path.join(storeFolder, `${createHash('sha256').update(`${STORE_SCHEMA}${storeKey}`).digest('hex')}.sqlite`);
}

function isStoreFailure(error: unknown): boolean {
  return errorCode(error) !== undefined;
}

function isUnreadableStore(error: unknown): boolean {
  const code: unknown = isRecord(error) ? error.errcode : null;
  return typeof code === 'number' && UNREADABLE_STORE_CODES.has(code & PRIMARY_CODE_MASK);
}

function deleteUsageStore(storeFile: UsageStoreFile, laneLog: LaneLog): boolean {
  try {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${databasePathOf(storeFile)}${suffix}`, { force: true });
    return true;
  } catch (error) {
    laneLog.warn('unreadable usage store could not be deleted', { error: errorMessage(error) });
    return false;
  }
}

function deleteOtherStores(storeFolder: string, databasePath: string, laneLog: LaneLog): void {
  const outdatedNames = fs.readdirSync(storeFolder).filter((name) => STORE_FILE_NAME.test(name) && !name.startsWith(path.basename(databasePath)));
  for (const name of outdatedNames) {
    try {
      fs.rmSync(path.join(storeFolder, name), { force: true });
    } catch (error) {
      laneLog.warn('outdated usage store kept until the next start', { path: name, error: errorMessage(error) });
    }
  }
}

function dataVersionOf(dataVersion: StatementSync): number {
  return DataVersionRow.parse(dataVersion.get()).data_version;
}

function connect(database: DatabaseSync, priceOf: PriceOf): Connection {
  const dataVersion = database.prepare('PRAGMA data_version');
  return {
    database,
    priceOf,
    entryByIdentity: database.prepare(`${SELECT_ENTRY} WHERE identity = ?`),
    entryByMessage: database.prepare(`${SELECT_ENTRY} WHERE message_id = ? ORDER BY id DESC LIMIT 1`),
    insertEntry: database.prepare(INSERT_ENTRY),
    replaceEntry: database.prepare(REPLACE_ENTRY),
    addOrigin: database.prepare('INSERT INTO origins (vendor, session_id, project, cwd) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET cwd = excluded.cwd RETURNING id'),
    addModel: database.prepare('INSERT INTO models (name, price) VALUES (?, ?) ON CONFLICT DO UPDATE SET name = excluded.name RETURNING id'),
    position: database.prepare('SELECT size, mtime_ms AS mtimeMs, line_start AS lineStart, tail_hash AS tailHash, reader_state AS readerState FROM files WHERE path = ?'),
    savePosition: database.prepare('INSERT OR REPLACE INTO files (path, size, mtime_ms, line_start, tail_hash, reader_state) VALUES (?, ?, ?, ?, ?, ?)'),
    daySums: database.prepare(SUM_ENTRIES_BY_ORIGIN_AND_MODEL),
    dataVersion,
    seenDataVersion: dataVersionOf(dataVersion),
    originIdByKey: new Map(),
    modelIdByName: new Map(),
    sumsByWindow: new Map(),
  };
}

function applyCurrentPrices({ database, priceOf }: Connection): void {
  const currentPriceById = new Map<number, { model: string; price: ModelPrice | null }>();
  const savePrice = database.prepare('UPDATE models SET price = ? WHERE id = ?');
  for (const { id, name, price: savedPrice } of ModelRows.parse(database.prepare('SELECT id, name, price FROM models').all())) {
    const resolved = priceOf(name);
    const currentPrice = JSON.stringify(resolved);
    if (currentPrice === savedPrice) continue;
    savePrice.run(currentPrice, id);
    currentPriceById.set(id, { model: name, price: resolved?.price ?? null });
  }
  if (currentPriceById.size === 0) return;
  const changedCosts: { entryId: number; costUSD: number | null }[] = [];
  for (const row of database.prepare(SELECT_ENTRY).iterate()) {
    const entry = StoredEntry.parse(row);
    const current = currentPriceById.get(entry.modelId);
    if (!current) continue;
    const costUSD = costOfEntry({ ...entry, model: current.model }, current.price);
    if (costUSD !== entry.costUSD) changedCosts.push({ entryId: entry.id, costUSD });
  }
  const saveCost = database.prepare('UPDATE entries SET cost_usd = ? WHERE id = ?');
  for (const { entryId, costUSD } of changedCosts) saveCost.run(costUSD, entryId);
}

function openedDatabase({ storeFile, laneLog }: UsageStoreSettings): DatabaseSync {
  if (storeFile === null) {
    const database = new DatabaseSync(':memory:');
    database.exec(STORE_SCHEMA);
    return database;
  }
  const databasePath = databasePathOf(storeFile);
  fs.mkdirSync(storeFile.storeFolder, { recursive: true, mode: STORE_FOLDER_MODE });
  deleteOtherStores(storeFile.storeFolder, databasePath, laneLog);
  return openDatabase(databasePath, STORE_SCHEMA);
}

function openConnection(settings: UsageStoreSettings): Connection {
  const database = openedDatabase(settings);
  try {
    const connection = connect(database, settings.priceOf);
    inTransaction(database, () => {
      database.exec('DELETE FROM origins WHERE id NOT IN (SELECT origin_id FROM entries)');
      applyCurrentPrices(connection);
    });
    return connection;
  } catch (error) {
    database.close();
    throw error;
  }
}

function forgetRemembered({ originIdByKey, modelIdByName, sumsByWindow }: Connection): void {
  originIdByKey.clear();
  modelIdByName.clear();
  sumsByWindow.clear();
}

function forgetIfChangedElsewhere(connection: Connection): void {
  const dataVersion = dataVersionOf(connection.dataVersion);
  if (dataVersion === connection.seenDataVersion) return;
  connection.seenDataVersion = dataVersion;
  forgetRemembered(connection);
}

function inOneCommit(connection: Connection, work: () => void): void {
  try {
    committed(connection.database, () => {
      forgetIfChangedElsewhere(connection);
      work();
    });
  } catch (error) {
    forgetRemembered(connection);
    throw error;
  }
}

function originIdOf({ addOrigin, originIdByKey }: Connection, { vendor, sessionId, project, cwd }: EntryOrigin): number {
  const key = JSON.stringify([vendor, sessionId, project, cwd]);
  const knownId = originIdByKey.get(key);
  if (knownId !== undefined) return knownId;
  const { id } = IdRow.parse(addOrigin.get(vendor, sessionId, project, cwd));
  originIdByKey.set(key, id);
  return id;
}

function modelIdOf({ addModel, modelIdByName }: Connection, model: string, resolved: ResolvedPrice | null): number {
  const knownId = modelIdByName.get(model);
  if (knownId !== undefined) return knownId;
  const { id } = IdRow.parse(addModel.get(model, JSON.stringify(resolved)));
  modelIdByName.set(model, id);
  return id;
}

function storedEntryOf(row: unknown): StoredEntry | null {
  return row === undefined ? null : StoredEntry.parse(row);
}

function forgetSumsHolding({ sumsByWindow }: Connection, timestampMs: number): void {
  for (const [key, { day }] of sumsByWindow) {
    if (timestampMs >= day.startMs && timestampMs < day.endMs) sumsByWindow.delete(key);
  }
}

function addEntry(connection: Connection, entry: IngestedEntry): AddedEntry | null {
  const sameIdentity = storedEntryOf(connection.entryByIdentity.get(entry.identity));
  const sameMessage = sameIdentity || entry.messageId === null ? null : storedEntryOf(connection.entryByMessage.get(entry.messageId));
  const { twin, isKept } = storedPlaceOf(sameIdentity, sameMessage, entry);
  if (!isKept) return null;
  const resolved = connection.priceOf(entry.model);
  const costUSD = costOfEntry(entry, resolved?.price ?? null);
  const columns = [
    entry.identity, entry.messageId, originIdOf(connection, entry), modelIdOf(connection, entry.model, resolved), entry.timestampMs,
    entry.input, entry.output, entry.cacheCreation5m, entry.cacheCreation1h, entry.cacheCreate, entry.cacheRead,
    entry.speed, entry.isSidechain ? 1 : 0, entry.reportedCostUSD, costUSD,
  ];
  forgetSumsHolding(connection, entry.timestampMs);
  if (!twin) {
    connection.insertEntry.run(...columns);
    return { costUSD, replaced: null };
  }
  forgetSumsHolding(connection, twin.timestampMs);
  connection.replaceEntry.run(...columns, twin.id);
  return { costUSD, replaced: twin };
}

function pruneBefore({ database, sumsByWindow }: Connection, cutoffMs: number): void {
  const { changes } = database.prepare('DELETE FROM entries WHERE timestamp_ms < ?').run(cutoffMs);
  if (Number(changes) === 0) return;
  for (const [key, { day }] of sumsByWindow) {
    if (day.startMs < cutoffMs) sumsByWindow.delete(key);
  }
}

function forgetPositionsExcept({ database }: Connection, listedPaths: ReadonlySet<string>): void {
  const storedPaths = PathRows.parse(database.prepare('SELECT path FROM files').all()).map((row) => row.path);
  const gonePaths = storedPaths.filter((storedPath) => !listedPaths.has(storedPath));
  if (gonePaths.length === 0) return;
  const forget = database.prepare('DELETE FROM files WHERE path = ?');
  inTransaction(database, () => { for (const gonePath of gonePaths) forget.run(gonePath); });
}

function sumsOf(connection: Connection, day: DayWindow): readonly DaySum[] {
  forgetIfChangedElsewhere(connection);
  const { daySums, sumsByWindow } = connection;
  const key = `${day.startMs}:${day.endMs}`;
  const kept = sumsByWindow.get(key);
  if (kept) return kept.sums;
  const sums = DaySums.parse(daySums.all(day.startMs, day.endMs));
  sumsByWindow.set(key, { day, sums });
  return sums;
}

function costBySessionSince({ database }: Connection, startMs: number): Map<string, number> {
  const rows = SessionCosts.parse(database.prepare(COST_BY_SESSION_SINCE).all(startMs));
  return new Map(rows.map((row) => [sessionKeyOf(row), row.costUSD]));
}

function streamBurnRateSamples({ database }: Connection, visit: (sample: BurnRateSample) => void): void {
  const statement = database.prepare(STREAM_BURN_RATE_SAMPLES);
  for (const row of statement.iterate()) {
    visit(BurnRateSampleRow.parse(row));
  }
}

function savedListOf<Item>({ database }: Connection, key: string, itemSchema: z.ZodType<Item>): Item[] {
  return z.array(itemSchema).safeParse(parseJsonOrNull(metaValue(database, key))).data ?? [];
}

function openUsageStore(settings: UsageStoreSettings): UsageStore {
  const connection = openConnection(settings);
  return {
    inOneCommit: (work) => inOneCommit(connection, work),
    positionOf: (filePath) => {
      const row = connection.position.get(filePath);
      return row ? FilePosition.parse(row) : null;
    },
    savePosition: (filePath, { size, mtimeMs, lineStart, tailHash, readerState }) => {
      connection.savePosition.run(filePath, size, mtimeMs, lineStart, tailHash, readerState);
    },
    forgetPositionsExcept: (listedPaths) => forgetPositionsExcept(connection, listedPaths),
    add: (entry) => addEntry(connection, entry),
    pruneBefore: (cutoffMs) => pruneBefore(connection, cutoffMs),
    entryCount: () => CountRow.parse(connection.database.prepare('SELECT COUNT(*) AS count FROM entries').get()).count,
    sumsOf: (day) => sumsOf(connection, day),
    costBySessionSince: (startMs) => costBySessionSince(connection, startMs),
    streamBurnRateSamples: (visit) => streamBurnRateSamples(connection, visit),
    codexRateLimits: () => savedListOf(connection, CODEX_RATE_LIMITS_KEY, CodexRateLimits),
    saveCodexRateLimits: (readings) => saveMetaValue(connection.database, CODEX_RATE_LIMITS_KEY, JSON.stringify(readings)),
    warehouseTokensByDay: () => new Map(savedListOf(connection, WAREHOUSE_TOKENS_KEY, TokensOfDay)),
    saveWarehouseTokensByDay: (tokensByDay) => saveMetaValue(connection.database, WAREHOUSE_TOKENS_KEY, JSON.stringify([...tokensByDay])),
    close: () => connection.database.close(),
  };
}

export { deleteUsageStore, isStoreFailure, isUnreadableStore, openUsageStore };
export type { PriceOf, UsageStore, UsageStoreFile };
