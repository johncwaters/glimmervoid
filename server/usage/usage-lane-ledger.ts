import nodeFsPromises from 'node:fs/promises';

import { laneMapFromLedger, normalizeLedgerEntry, pruneLedger } from './core/usage-lane-core.ts';
import type { LaneLedgerEntry } from './core/usage-lane-core.ts';
import type { RecordLane } from '../lanes/ephemeral-session.ts';
import { createJsonStateStore, jsonStateLoadError, loadJsonStateFile, loadedJsonValue } from '../json-file.ts';
import { splitEntriesByReadability } from '../core/unread-entries-core.ts';
import { VersionOneEntriesDocument } from '../../shared/contracts/versioned-entries.ts';
import { isRecord } from '../../shared/coerce.ts';
import { createLaneLog } from '../lanes/lane-log.ts';
import type { LaneLog } from '../lanes/lane-log.ts';
import { errorMessage } from '../../shared/text.ts';
import { createSerialQueue } from '../spawn-gate.ts';
import { clock } from '../../shared/clock.ts';

type LedgerFileSystem = Pick<typeof nodeFsPromises, 'readFile' | 'mkdir' | 'writeFile' | 'rename' | 'rm' | 'appendFile'>;

interface LaneLedgerOptions {
  ledgerPath?: string | null;
  fsPromises?: LedgerFileSystem;
  nowFn?: () => number;
  retainDays?: number;
  logger?: Pick<Console, 'warn'> | null;
}

interface LaneLedger {
  load(): Promise<void>;
  record: RecordLane;
  whenIdle(): Promise<void>;
}

interface LoadedLedgerEntry {
  entry: LaneLedgerEntry;
  rawEntry: unknown;
}

function readLedgerEntry(rawEntry: unknown): LoadedLedgerEntry | null {
  const entry = isRecord(rawEntry) ? normalizeLedgerEntry(rawEntry) : null;
  return entry === null ? null : { entry, rawEntry };
}

function parseLedger(raw: unknown): VersionOneEntriesDocument | null {
  return VersionOneEntriesDocument.safeParse(raw).data ?? null;
}

function createLaneMapReader({ ledgerPath, laneLog }: { ledgerPath: string | null; laneLog: Pick<LaneLog, 'warn'> }): () => Promise<ReadonlyMap<string, string>> {
  let laneByKey: ReadonlyMap<string, string> = new Map();
  return async () => {
    if (ledgerPath === null) return laneByKey;
    const outcome = await loadJsonStateFile({ filePath: ledgerPath, parse: parseLedger, quarantine: false });
    if (outcome.status !== 'loaded' && outcome.status !== 'missing') {
      laneLog.warn('ledger unreadable, keeping the lanes read before', { path: ledgerPath, error: errorMessage(jsonStateLoadError(outcome)) });
      return laneByKey;
    }
    const { understood } = splitEntriesByReadability(loadedJsonValue(outcome)?.entries ?? [], readLedgerEntry);
    laneByKey = laneMapFromLedger(understood.map((loaded) => loaded.entry));
    return laneByKey;
  };
}

function ledgerEntryKey({ vendor, sessionId, lane, ts }: LaneLedgerEntry): string {
  return JSON.stringify([vendor, sessionId, lane, ts]);
}

function createLaneLedger({
  ledgerPath = null,
  fsPromises = nodeFsPromises,
  nowFn = clock.nowMs,
  retainDays = 365,
  logger = null,
}: LaneLedgerOptions = {}): LaneLedger {
  const laneLog = createLaneLog({ prefix: '[usage]', logger });
  let entries: LaneLedgerEntry[] = [];
  let loadedLedger: VersionOneEntriesDocument | null = null;
  let entriesThisVersionCannotRead: unknown[] = [];
  let loadedRawEntryByKey = new Map<string, unknown>();
  const opsQueue = createSerialQueue();

  const store = createJsonStateStore<VersionOneEntriesDocument>({
    name: 'ledger',
    filePath: ledgerPath,
    fsPromises,
    nowMs: nowFn,
    warn: laneLog.warn,
    parse: parseLedger,
    adopt: (ledger) => {
      loadedLedger = ledger;
      const { understood, unread } = splitEntriesByReadability(ledger?.entries ?? [], readLedgerEntry);
      entriesThisVersionCannotRead = unread;
      loadedRawEntryByKey = new Map(understood.map((loaded) => [ledgerEntryKey(loaded.entry), loaded.rawEntry]));
      entries = pruneLedger(understood.map((loaded) => loaded.entry), { now: nowFn(), retainDays });
    },
  });

  function load(): Promise<void> {
    return store.load();
  }

  async function persist(): Promise<void> {
    const entriesAsWritten = entries.map((entry) => loadedRawEntryByKey.get(ledgerEntryKey(entry)) ?? entry);
    const ledger = { ...loadedLedger, version: 1, updatedAt: new Date(nowFn()).toISOString(), entries: [...entriesThisVersionCannotRead, ...entriesAsWritten] };
    await store.write(ledger, () => `${JSON.stringify(ledger, null, 2)}\n`);
  }

  const record: RecordLane = (sessionId, lane, vendor = 'claude') => {
    if (!ledgerPath || !sessionId || !lane) return;

    void opsQueue.run(async () => {
      await load();
      const existing = entries.find((entry) => entry.sessionId === sessionId && entry.vendor === vendor);
      if (existing && existing.lane === lane) return;
      entries = pruneLedger([...entries, { vendor, sessionId, lane, ts: nowFn() }], { now: nowFn(), retainDays });
      await persist();
    }).catch((error: unknown) => laneLog.warn('ledger record failed', { error: errorMessage(error) }));
  };

  function whenIdle(): Promise<void> {
    return opsQueue.idle().then(() => store.idle());
  }

  return { load, record, whenIdle };
}

export { createLaneLedger, createLaneMapReader };
