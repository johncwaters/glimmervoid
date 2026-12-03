import fs from 'node:fs';
import path from 'node:path';
import { glimmervoidHomeDir } from './config-store.ts';
import { z } from 'zod';
import { appendJsonLine, writeTextAtomicSync } from './json-file.ts';
import type { RemovalCause, RemovalKind, RemovalRecord } from '../shared/contracts/removal-record.ts';
import { errorMessage, isMissingFileError } from '../shared/text.ts';
import { clock } from '../shared/clock.ts';

const REMOVAL_JOURNAL_RETAIN_MS = 30 * 24 * 60 * 60 * 1000;
const TimestampedLine = z.object({ ts: z.number() });

function removalsJournalPath(glimmervoidHome: string): string {
  return path.join(glimmervoidHome, 'logs', 'removals.jsonl');
}

async function appendRemovalRecord(journalPath: string, record: RemovalRecord, log: Pick<Console, 'warn'> = console): Promise<boolean> {
  return appendJsonLine(journalPath, record, { mkdir: true }).then(() => true, (error: unknown) => {
    log.warn(`[removals] kept ${record.path ?? record.branch} because its removal record could not be written: ${errorMessage(error)}`);
    return false;
  });
}

function appendRemovalRecordSync(journalPath: string, record: RemovalRecord, log: Pick<Console, 'warn'> = console): boolean {
  try {
    fs.mkdirSync(path.dirname(journalPath), { recursive: true });
    fs.appendFileSync(journalPath, `${JSON.stringify(record)}\n`, 'utf8');
    return true;
  } catch (error) {
    log.warn(`[removals] kept ${record.path ?? record.branch} because its removal record could not be written: ${errorMessage(error)}`);
    return false;
  }
}

async function recordSweptPath({ cause, kind, path: sweptPath, checksPassed, sessionId = null, journalPath = removalsJournalPath(glimmervoidHomeDir()), log = console }: {
  cause: RemovalCause;
  kind: RemovalKind;
  path: string;
  checksPassed: string[];
  sessionId?: string | null;
  journalPath?: string;
  log?: Pick<Console, 'warn'>;
}): Promise<boolean> {
  return appendRemovalRecord(journalPath, {
    ts: clock.nowMs(), cause, kind, path: sweptPath, branch: null, projectPath: null, sessionId, checksPassed, pid: process.pid,
  }, log);
}

function timestampOf(journalLine: string): number | null {
  try {
    const parsed = TimestampedLine.safeParse(JSON.parse(journalLine));
    return parsed.success ? parsed.data.ts : null;
  } catch {
    return null;
  }
}

function readJournalTextSync(journalPath: string): string | null {
  try {
    return fs.readFileSync(journalPath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function rewriteWithRecentRecordsSync(journalPath: string, nowMs: number): void {
  const journalText = readJournalTextSync(journalPath);
  if (journalText === null) return;
  const oldestKeptMs = nowMs - REMOVAL_JOURNAL_RETAIN_MS;
  const journalLines = journalText.split('\n').filter((journalLine) => journalLine !== '');
  const keptLines = journalLines.filter((journalLine) => (timestampOf(journalLine) ?? -Infinity) >= oldestKeptMs);
  if (keptLines.length === journalLines.length) return;
  writeTextAtomicSync(journalPath, keptLines.map((keptLine) => `${keptLine}\n`).join(''));
}

function trimRemovalJournalSync(journalPath: string, nowMs: number, log: Pick<Console, 'warn'> = console): void {
  try {
    rewriteWithRecentRecordsSync(journalPath, nowMs);
  } catch (error) {
    log.warn(`[removals] kept the whole journal because trimming it failed: ${errorMessage(error)}`);
  }
}

export { appendRemovalRecord, appendRemovalRecordSync, recordSweptPath, removalsJournalPath, trimRemovalJournalSync };
