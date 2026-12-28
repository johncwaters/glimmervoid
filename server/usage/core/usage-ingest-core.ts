import path from 'node:path';
import { z } from 'zod';

import { ANTIGRAVITY_TRANSCRIPT_FILENAME, ANTIGRAVITY_USAGE_MARKER, antigravityDedupIdentity, parseAntigravityUsageLine } from './usage-antigravity-core.ts';
import { CODEX_USAGE_MARKERS, codexDedupIdentity, codexSessionIdFromPath, createCodexUsageState, parseCodexRateLimitsLine, parseCodexUsageLine } from './usage-codex-core.ts';
import type { CodexRateLimitSnapshot, CodexUsageState } from './usage-codex-core.ts';
import { CLAUDE_USAGE_MARKER, dedupKeys, expandAdvisorIterations, identityFromRelPath, parseUsageLine, shouldReplace } from './usage-entry-core.ts';
import type { UsageEntry } from './usage-entry-core.ts';
import { PI_SESSION_HEADER_MARKER, PI_USAGE_MARKER, parsePiSessionCwd, parsePiUsageLine } from './usage-pi-core.ts';
import { costForEntry } from './usage-pricing-core.ts';
import type { ModelPrice } from './usage-pricing-core.ts';
import { parseJsonOrNull } from '../../../shared/coerce.ts';

const USAGE_INGEST_DIGEST = '578166749c8f10ce';
const NEWLINE = 0x0a;

type UsageVendor = 'claude' | 'codex' | 'antigravity' | 'pi';

interface TranscriptSource {
  vendor: UsageVendor;
  filePath: string;
  relativePath: string;
}

interface OrderedTranscript {
  vendor: UsageVendor;
  file: string;
  kind: string;
  createdMs: number;
}

interface ReaderState {
  codexUsage: CodexUsageState;
  codexRateLimits: CodexRateLimitSnapshot[];
  piCwd: string;
}

interface UsageCounts {
  input: number;
  output: number;
  cacheCreation5m: number;
  cacheCreation1h: number;
  cacheCreate: number;
  cacheRead: number;
  speed: string | null;
  isSidechain: boolean;
  reportedCostUSD: number | null;
}

interface EntryOrigin {
  vendor: UsageVendor;
  sessionId: string;
  project: string;
  cwd: string;
}

interface IngestedEntry extends UsageCounts, EntryOrigin {
  identity: string;
  messageId: string | null;
  model: string;
  timestampMs: number;
}

type LineReader = (source: TranscriptSource, line: string, lineStart: number, state: ReaderState) => IngestedEntry[];

const StoredCodexUsage = z.strictObject({ model: z.string().nullable(), totalTokenUsage: z.record(z.string(), z.unknown()).nullable() });
const StoredPiReader = z.strictObject({ piCwd: z.string() });

const USAGE_MARKERS_BY_VENDOR: Readonly<Record<UsageVendor, readonly Buffer[]>> = {
  claude: [Buffer.from(CLAUDE_USAGE_MARKER)],
  codex: CODEX_USAGE_MARKERS.map((marker) => Buffer.from(marker)),
  antigravity: [Buffer.from(ANTIGRAVITY_USAGE_MARKER)],
  pi: [PI_USAGE_MARKER, PI_SESSION_HEADER_MARKER].map((marker) => Buffer.from(marker)),
};

function isUsageFile(vendor: UsageVendor, fileName: string): boolean {
  if (vendor === 'antigravity') return fileName === ANTIGRAVITY_TRANSCRIPT_FILENAME;
  return fileName.endsWith('.jsonl');
}

function createdMsOf({ birthtimeMs, mtimeMs }: { birthtimeMs: number; mtimeMs: number }): number {
  return birthtimeMs > 0 ? Math.min(birthtimeMs, mtimeMs) : mtimeMs;
}

function withoutArchivedCopies<Transcript extends OrderedTranscript>(rollouts: readonly Transcript[]): Transcript[] {
  const rolloutByName = new Map<string, Transcript>();
  for (const rollout of rollouts) {
    const name = path.basename(rollout.file);
    const known = rolloutByName.get(name);
    if (!known || (known.kind === 'archived' && rollout.kind !== 'archived')) rolloutByName.set(name, rollout);
  }
  return [...rolloutByName.values()];
}

function compareByCreation(left: OrderedTranscript, right: OrderedTranscript): number {
  if (left.createdMs !== right.createdMs) return left.createdMs - right.createdMs;
  return left.file < right.file ? -1 : 1;
}

function transcriptsInReadOrder<Transcript extends OrderedTranscript>(transcripts: readonly Transcript[]): Transcript[] {
  const codexRollouts = withoutArchivedCopies(transcripts.filter(({ vendor }) => vendor === 'codex'));
  const otherTranscripts = transcripts.filter(({ vendor }) => vendor !== 'codex');
  return [...otherTranscripts, ...codexRollouts].sort(compareByCreation);
}

function relativeToRoot(file: string, roots: readonly { dir: string }[]): string {
  const owner = roots.find(({ dir }) => file.startsWith(`${dir}${path.sep}`));
  return owner ? path.relative(owner.dir, file) : path.basename(file);
}

function nearestHit(hits: readonly number[]): number {
  let nearest = -1;
  for (const hit of hits) {
    if (hit !== -1 && (nearest === -1 || hit < nearest)) nearest = hit;
  }
  return nearest;
}

function visitMarkedLines(block: Buffer, markers: readonly Buffer[], onLine: (line: string, lineStart: number) => void): void {
  const nextHits = markers.map((marker) => block.indexOf(marker));
  let hit = nearestHit(nextHits);
  while (hit !== -1) {
    const lineStart = block.lastIndexOf(NEWLINE, hit) + 1;
    const lineEnd = block.indexOf(NEWLINE, hit);
    if (lineEnd === -1) return;
    onLine(block.toString('utf8', lineStart, lineEnd), lineStart);
    for (let index = 0; index < markers.length; index += 1) {
      if (nextHits[index] === -1 || nextHits[index] > lineEnd) continue;
      nextHits[index] = block.indexOf(markers[index], lineEnd + 1);
    }
    hit = nearestHit(nextHits);
  }
}

function newReaderState(): ReaderState {
  return { codexUsage: createCodexUsageState(), codexRateLimits: [], piCwd: '' };
}

function readerStateFrom(storedState: string | null): ReaderState | null {
  if (storedState === null) return newReaderState();
  const stored = parseJsonOrNull(storedState);
  const piReader = StoredPiReader.safeParse(stored);
  if (piReader.success) return { ...newReaderState(), ...piReader.data };
  const codexUsage = StoredCodexUsage.safeParse(stored);
  return codexUsage.success ? { ...newReaderState(), codexUsage: codexUsage.data } : null;
}

function storedReaderStateOf(vendor: UsageVendor, { codexUsage, piCwd }: ReaderState): string | null {
  if (vendor === 'pi') return JSON.stringify({ piCwd });
  return vendor === 'codex' ? JSON.stringify(codexUsage) : null;
}

function ingestedEntryOf(entry: UsageEntry, identity: string, messageId: string | null, origin: EntryOrigin): IngestedEntry {
  return {
    ...origin,
    identity,
    messageId,
    model: entry.model ?? '',
    timestampMs: entry.timestampMs,
    input: entry.input,
    output: entry.output,
    cacheCreation5m: entry.cacheCreation5m ?? 0,
    cacheCreation1h: entry.cacheCreation1h ?? 0,
    cacheCreate: entry.cacheCreate,
    cacheRead: entry.cacheRead,
    speed: entry.speed ?? null,
    isSidechain: entry.isSidechain === true,
    reportedCostUSD: entry.costUSD,
  };
}

function claudeEntriesOf({ relativePath }: TranscriptSource, line: string, lineStart: number): IngestedEntry[] {
  const reply = parseUsageLine(line);
  if (!reply) return [];
  const { project, sessionId } = identityFromRelPath(relativePath);
  const origin: EntryOrigin = { vendor: 'claude', sessionId: reply.sessionId ?? sessionId ?? '', project: project ?? '', cwd: reply.cwd ?? '' };
  return [reply, ...expandAdvisorIterations(reply)].map((entry, index) => {
    const { primary, collision } = dedupKeys(entry);
    return ingestedEntryOf(entry, primary ?? `${relativePath}:${lineStart}:${index}`, collision, origin);
  });
}

function codexEntriesOf({ filePath }: TranscriptSource, line: string, _lineStart: number, state: ReaderState): IngestedEntry[] {
  const rateLimits = parseCodexRateLimitsLine(line);
  if (rateLimits) state.codexRateLimits.push(rateLimits);
  const sessionId = codexSessionIdFromPath(filePath);
  const entry = parseCodexUsageLine(line, state.codexUsage, { sessionId });
  const identity = codexDedupIdentity(entry);
  if (!entry || identity === null) return [];
  return [ingestedEntryOf(entry, identity, null, { vendor: 'codex', sessionId: sessionId ?? '', project: path.dirname(filePath), cwd: '' })];
}

function antigravityEntriesOf({ filePath }: TranscriptSource, line: string): IngestedEntry[] {
  const entry = parseAntigravityUsageLine(line, filePath);
  const identity = antigravityDedupIdentity(entry);
  if (!entry || identity === null) return [];
  return [ingestedEntryOf(entry, identity, null, { vendor: 'antigravity', sessionId: entry.sessionId ?? '', project: path.dirname(filePath), cwd: '' })];
}

function piEntriesOf({ filePath }: TranscriptSource, line: string, _lineStart: number, state: ReaderState): IngestedEntry[] {
  state.piCwd = parsePiSessionCwd(line) ?? state.piCwd;
  const entry = parsePiUsageLine(line, filePath);
  if (!entry) return [];
  return [ingestedEntryOf(entry, `pi:${entry.messageId}`, null, { vendor: 'pi', sessionId: entry.sessionId ?? '', project: path.basename(path.dirname(filePath)), cwd: state.piCwd })];
}

const LINE_READER_BY_VENDOR: Readonly<Record<UsageVendor, LineReader>> = {
  claude: claudeEntriesOf,
  codex: codexEntriesOf,
  antigravity: antigravityEntriesOf,
  pi: piEntriesOf,
};

function entriesOfLine(source: TranscriptSource, line: string, lineStart: number, state: ReaderState): IngestedEntry[] {
  return LINE_READER_BY_VENDOR[source.vendor](source, line, lineStart, state);
}

function storedPlaceOf<Stored extends UsageCounts>(sameIdentity: Stored | null, sameMessage: Stored | null, candidate: IngestedEntry): { twin: Stored | null; isKept: boolean } {
  const isSidechainCopy = sameMessage !== null && (sameMessage.isSidechain || candidate.isSidechain);
  const twin = sameIdentity ?? (isSidechainCopy ? sameMessage : null);
  return { twin, isKept: shouldReplace(twin, candidate) };
}

function costOfEntry({ reportedCostUSD, ...counts }: UsageCounts & { model: string }, price: ModelPrice | null): number | null {
  const { costUSD, priced } = costForEntry({ ...counts, costUSD: reportedCostUSD }, price);
  return priced ? costUSD : null;
}

export { USAGE_INGEST_DIGEST, USAGE_MARKERS_BY_VENDOR, costOfEntry, createdMsOf, entriesOfLine, isUsageFile, newReaderState, readerStateFrom, relativeToRoot, storedPlaceOf, storedReaderStateOf, transcriptsInReadOrder, visitMarkedLines };
export type { EntryOrigin, IngestedEntry, ReaderState, UsageVendor };
