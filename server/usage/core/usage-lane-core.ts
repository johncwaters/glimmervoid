import { numberOr, rawTextOr } from '../../../shared/coerce.ts';

export interface LaneLedgerEntry {
  vendor: string;
  sessionId: string;
  lane: string;
  ts: number;
}

type RawLedgerEntries = (RawLaneLedgerEntry | null | undefined)[] | null | undefined;

interface RawLaneLedgerEntry {
  vendor?: unknown;
  sessionId?: unknown;
  claudeSessionId?: unknown;
  lane?: unknown;
  ts?: unknown;
}

const INTERACTIVE_LANE = 'interactive';

function vendorOf(value: unknown): string {
  const vendor = rawTextOr(value, null);
  return vendor === null ? 'claude' : vendor;
}

function laneKey(vendor: unknown, sessionId: string): string {
  return `${vendorOf(vendor)}:${sessionId}`;
}

function normalizeLedgerEntry(entry: RawLaneLedgerEntry | null | undefined): LaneLedgerEntry | null {
  const sessionId = rawTextOr(entry?.sessionId, null) || rawTextOr(entry?.claudeSessionId, null);
  const lane = rawTextOr(entry?.lane, null);
  if (!sessionId || !lane) return null;
  const vendor = vendorOf(entry?.vendor);
  const ts = numberOr(entry?.ts, 0);
  return { vendor, sessionId, lane, ts: ts > 0 ? ts : 0 };
}

function normalizeLedger(entries: RawLedgerEntries): LaneLedgerEntry[] {
  const byKey = new Map<string, LaneLedgerEntry>();
  for (const raw of entries || []) {
    const entry = normalizeLedgerEntry(raw);
    if (!entry) continue;

    const key = laneKey(entry.vendor, entry.sessionId);
    const existing = byKey.get(key);
    if (existing && existing.ts > entry.ts) continue;
    byKey.set(key, entry);
  }
  return Array.from(byKey.values()).sort(compareEntries);
}

function pruneLedger(
  entries: RawLedgerEntries,
  { now, retainDays }: { now?: unknown; retainDays?: unknown } = {},
): LaneLedgerEntry[] {
  const normalized = normalizeLedger(entries);
  const days = typeof retainDays === 'number' && Number.isInteger(retainDays) && retainDays > 0 ? retainDays : null;
  const nowMs = numberOr(now, 0);
  if (days === null || nowMs <= 0) return normalized;
  const cutoff = nowMs - days * 24 * 60 * 60 * 1000;

  return normalized.filter((entry) => entry.ts === 0 || entry.ts >= cutoff);
}

function laneMapFromLedger(entries: RawLedgerEntries): Map<string, string> {
  const laneByKey = new Map<string, string>();
  for (const entry of normalizeLedger(entries)) laneByKey.set(laneKey(entry.vendor, entry.sessionId), entry.lane);
  return laneByKey;
}

function compareEntries(a: LaneLedgerEntry, b: LaneLedgerEntry): number {
  if (a.ts !== b.ts) return a.ts - b.ts;
  return laneKey(a.vendor, a.sessionId).localeCompare(laneKey(b.vendor, b.sessionId));
}

export { INTERACTIVE_LANE, laneMapFromLedger, normalizeLedgerEntry, pruneLedger };
