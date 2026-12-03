import nodeFsPromises from 'node:fs/promises';

import { laneMapFromLedger, normalizeLedgerEntry, pruneLedger } from './core/usage-lane-core.ts';
import type { LaneLedgerEntry } from './core/usage-lane-core.ts';
import type { RecordLane } from '../lanes/ephemeral-session.ts';
import { createJsonStateStore } from '../json-file.ts';
import { splitEntriesByReadability } from '../core/unread-entries-core.ts';
import { VersionOneEntriesDocument } from '../../shared/contracts/versioned-entries.ts';
import { isRecord } from '../../shared/coerce.ts';
import { createLaneLog } from '../lanes/lane-log.ts';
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
  laneMap(): Map<string, string>;
  snapshot(): LaneLedgerEntry[];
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

function isSameLedgerEntry(first: LaneLedgerEntry, second: LaneLedgerEntry): boolean {
  return first.vendor === second.vendor && first.sessionId === second.sessionId && first.lane === second.lane && first.ts === second.ts;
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
  let loadedEntries: LoadedLedgerEntry[] = [];
  const opsQueue = createSerialQueue();

  const store = createJsonStateStore<VersionOneEntriesDocument>({
    name: 'ledger',
    filePath: ledgerPath,
    fsPromises,
    nowMs: nowFn,
    warn: laneLog.warn,
    parse: (raw) => VersionOneEntriesDocument.safeParse(raw).data ?? null,
    adopt: (ledger) => {
      loadedLedger = ledger;
      const { understood, unread } = splitEntriesByReadability(ledger?.entries ?? [], readLedgerEntry);
      entriesThisVersionCannotRead = unread;
      loadedEntries = understood;
      entries = pruneLedger(understood.map((loaded) => loaded.entry), { now: nowFn(), retainDays });
    },
  });

  function load(): Promise<void> {
    return store.load();
  }

  async function persist(): Promise<void> {
    const entriesAsWritten = entries.map((entry) => loadedEntries.find((loaded) => isSameLedgerEntry(loaded.entry, entry))?.rawEntry ?? entry);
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

  function laneMap(): Map<string, string> {
    return laneMapFromLedger(entries);
  }

  function snapshot(): LaneLedgerEntry[] {
    return entries.map((entry) => ({ ...entry }));
  }

  return { load, record, laneMap, snapshot, whenIdle };
}

export { createLaneLedger };
