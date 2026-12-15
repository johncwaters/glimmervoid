import path from 'node:path';
import { codexHomes, configDirOverride, expandTilde, normalizeHomeCandidates, projectDirCandidates, resolveHomeDir, vendorHomes } from '../../core/claude-config-paths-core.ts';
import { nextBackoffMs } from '../../../shared/backoff.ts';
import { textOr } from '../../../shared/coerce.ts';
import { ANTIGRAVITY_TRANSCRIPT_FILENAME } from './usage-antigravity-core.ts';
import { isPathInside } from '../../../shared/paths.ts';
import { splitLines } from '../../../shared/text.ts';
import { KIMI_USAGE_FILENAME } from './usage-kimi-core.ts';
import { openCodeDbPaths } from './usage-opencode-core.ts';
import { z } from 'zod';
import { UsageScanSnapshot, UsageScanSnapshotEntry } from '../../../shared/contracts/usage-scan-snapshot.ts';

export type PassOutcome = 'complete' | 'byte-limited' | 'io-failed';

interface FileReadCursor {
  offset?: number;
  size?: number;
  mtimeMs?: number;
}

export interface VendorRoot {
  dir: string;
  kind: 'active' | 'archived' | 'flat';
  home: string;
}

interface ResolvedDir {
  dir: string;
  realDir: string;
}

function scopedScanRoots<Root extends { vendor: string; dir: string }>(
  scopeDirs: readonly ResolvedDir[],
  roots: readonly (Root & ResolvedDir)[],
): Root[] | null {
  const scopedRoots: Root[] = [];
  for (const scopeDir of [...scopeDirs].sort((left, right) => left.realDir.length - right.realDir.length)) {
    const ownerAsWritten = roots.find((root) => isPathInside(root.dir, scopeDir.dir, { allowEqual: false }));
    const owner = ownerAsWritten ?? roots.find((root) => isPathInside(root.realDir, scopeDir.realDir, { allowEqual: false }));
    if (!owner || owner.vendor === 'antigravity') return null;
    const claudeProjectDir = ownerAsWritten ? path.resolve(scopeDir.dir) : path.join(owner.dir, path.relative(owner.realDir, scopeDir.realDir));
    const ownerRoots = owner.vendor === 'claude' ? [{ ...owner, dir: claudeProjectDir }] : roots.filter((root) => root.vendor === owner.vendor);
    scopedRoots.push(...ownerRoots.filter(({ dir }) => !scopedRoots.some((scopedRoot) => isPathInside(scopedRoot.dir, dir))));
  }
  return scopedRoots.length > 0 ? scopedRoots : null;
}

function decideFileRead(
  prior: FileReadCursor | null | undefined,
  stat: { size?: unknown; mtimeMs?: unknown } | null | undefined,
): { action: 'restart' | 'skip' | 'append'; readFrom: number } {
  if (!prior) return { action: 'restart', readFrom: 0 };
  if (!stat || typeof stat.size !== 'number') return { action: 'skip', readFrom: prior.offset || 0 };
  if (stat.size < (prior.size || 0)) return { action: 'restart', readFrom: 0 };
  if (stat.size < (prior.offset || 0)) return { action: 'restart', readFrom: 0 };
  if (stat.size === (prior.offset || 0) && stat.mtimeMs === prior.mtimeMs) return { action: 'skip', readFrom: prior.offset || 0 };
  return { action: 'append', readFrom: prior.offset || 0 };
}

function resolveProjectsDirs(
  env: NodeJS.ProcessEnv = process.env,
  extraDirs: string[] = [],
  isDirectory?: (candidate: string) => boolean,
  homeDir: string | null = null,
): string[] {
  if (typeof isDirectory !== 'function') throw new TypeError('resolveProjectsDirs requires an isDirectory function');
  const surviving = projectDirCandidates(env, extraDirs, homeDir).filter(isDirectory);
  if (!configDirOverride(env)) return surviving;
  const overrideSurvivors = projectDirCandidates(env, [], homeDir).filter(isDirectory);
  if (overrideSurvivors.length === 0) throw new Error('CLAUDE_CONFIG_DIR is set but no projects directory exists');
  return surviving;
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

function passOutcome(
  { byteLimited, ioFailures }: { byteLimited: boolean; ioFailures: number },
): PassOutcome {
  if (ioFailures > 0) return 'io-failed';
  if (byteLimited) return 'byte-limited';
  return 'complete';
}

function shouldPersistWarehouse(
  { outcome, storeReset }: { outcome: PassOutcome; storeReset: boolean },
): boolean {
  if (outcome === 'complete') return true;
  if (outcome === 'byte-limited') return false;
  return !storeReset;
}

const SCAN_SNAPSHOT_VERSION = 1;
const SCAN_SNAPSHOT_INGEST_DIGEST = '0b286051d45a6ae2';
const SCAN_SNAPSHOT_MIN_INTERVAL_MS = 30 * 60 * 1000;
const SNAPSHOT_ENTRY_BATCH_SIZE = 2000;
const UsageScanSnapshotWithRawEntries = UsageScanSnapshot.extend({ entries: z.array(z.unknown()) });
const UsageScanSnapshotEntryBatch = z.array(UsageScanSnapshotEntry);
type UsageScanSnapshotHeader = Omit<UsageScanSnapshot, 'entries'>;

function scanConfigKey(
  { appVersion, vendors, extraProjectsDirs, costMode, retainDays, hasMonthlyBudget, env, homeDir }: {
    appVersion: string;
    vendors: { codex?: boolean; grok?: boolean; kimi?: boolean; antigravity?: boolean; pi?: boolean; opencode?: boolean } | null | undefined;
    extraProjectsDirs: string[];
    costMode: string;
    retainDays: number;
    hasMonthlyBudget: boolean;
    env: NodeJS.ProcessEnv;
    homeDir: string;
  },
): string {
  return JSON.stringify({
    appVersion,
    ingestDigest: SCAN_SNAPSHOT_INGEST_DIGEST,
    codex: vendors?.codex !== false,
    grok: vendors?.grok !== false,
    kimi: vendors?.kimi !== false,
    antigravity: vendors?.antigravity !== false,
    pi: vendors?.pi !== false,
    opencode: vendors?.opencode !== false,
    claudeRoots: projectDirCandidates(env, extraProjectsDirs, homeDir),
    codexHomes: codexHomes(env, homeDir),
    grokHomes: grokHomes(env, homeDir),
    kimiHomes: kimiHomes(env, homeDir),
    antigravityBrainRoots: antigravityBrainRoots(env, homeDir),
    piSessionRoots: piSessionRootCandidates(env, homeDir).map((root) => root.dir),
    openCodeDbPaths: openCodeDbPaths(env, homeDir),
    costMode,
    retainDays,
    hasMonthlyBudget,
  });
}

function decodeScanSnapshotHeader(raw: unknown, configKey: string): { header: UsageScanSnapshotHeader; rawEntries: unknown[] } | null {
  const parsed = UsageScanSnapshotWithRawEntries.safeParse(raw);
  if (!parsed.success) return null;
  if (parsed.data.version !== SCAN_SNAPSHOT_VERSION) return null;
  if (parsed.data.configKey !== configKey) return null;
  const { entries: rawEntries, ...header } = parsed.data;
  return { header, rawEntries };
}

function decodeSnapshotEntryBatch(rawEntries: unknown[]): UsageScanSnapshotEntry[] | null {
  const parsed = UsageScanSnapshotEntryBatch.safeParse(rawEntries);
  return parsed.success ? parsed.data : null;
}

function snapshotEntryBatchText(entryBatch: readonly UsageScanSnapshotEntry[]): string {
  return JSON.stringify(entryBatch).slice(1, -1);
}

function snapshotTextOf(header: UsageScanSnapshotHeader, entryBatchTexts: readonly string[]): string {
  const headerText = JSON.stringify(header);
  const nonEmptyBatchTexts = entryBatchTexts.filter((batchText) => batchText !== '');
  return `${headerText.slice(0, -1)},"entries":[${nonEmptyBatchTexts.join(',')}]}`;
}

function shouldPersistSnapshot(
  { bytesReadSinceLastWrite, storeReset, becameCaughtUp, nowMs, lastWrittenMs, minIntervalMs }: {
    bytesReadSinceLastWrite: number;
    storeReset: boolean;
    becameCaughtUp: boolean;
    nowMs: number;
    lastWrittenMs: number | null;
    minIntervalMs: number;
  },
): boolean {
  if (storeReset || becameCaughtUp) return true;
  if (bytesReadSinceLastWrite === 0) return false;
  if (lastWrittenMs === null) return true;
  return nowMs - lastWrittenMs >= minIntervalMs;
}

function continuationDelayMs(
  { outcome, ioFailureStreak, partialMs }: {
    outcome: PassOutcome;
    ioFailureStreak: number;
    partialMs: number;
  },
): number | null {
  if (outcome === 'complete') return null;
  if (outcome === 'byte-limited') return partialMs;
  return nextBackoffMs({ attempt: ioFailureStreak, baseMs: 30_000, maxMs: 300_000 });
}

function shouldEvaluateDespiteIoFailures(
  { ioFailureStreak, limit }: { ioFailureStreak: number; limit: number },
): boolean {
  if (!Number.isFinite(ioFailureStreak) || !Number.isFinite(limit)) return false;
  if (limit <= 0) return false;
  return ioFailureStreak >= limit;
}

function grokHomes(env: NodeJS.ProcessEnv = process.env, homeDir: string | null = null): string[] {
  return vendorHomes(env, 'GROK_HOME', '.grok', homeDir);
}

function kimiHomes(env: NodeJS.ProcessEnv = process.env, homeDir: string | null = null): string[] {
  return vendorHomes(env, 'KIMI_CODE_HOME', '.kimi-code', homeDir);
}

const ANTIGRAVITY_BRAIN_FOLDERS = Object.freeze(['antigravity-cli', 'antigravity'] as const);

function antigravityBrainRoots(env: NodeJS.ProcessEnv = process.env, homeDir: string | null = null): string[] {
  const override = textOr(env?.ANTIGRAVITY_BRAIN_DIR, null);
  if (override) return normalizeHomeCandidates(override.split(','), env, homeDir);
  const home = resolveHomeDir(env, homeDir);
  if (!home) return [];
  return ANTIGRAVITY_BRAIN_FOLDERS.map((folder) => path.join(home, '.gemini', folder, 'brain'));
}

function antigravityBrainRootCandidates(env: NodeJS.ProcessEnv = process.env, homeDir: string | null = null): VendorRoot[] {
  return antigravityBrainRoots(env, homeDir).map((dir) => ({ dir, kind: 'active', home: path.dirname(dir) }));
}

function antigravityMetadataPathForBrainRoot(brainRoot: string): string {
  return path.join(path.dirname(brainRoot), 'cache', 'conversation_metadata.json');
}

function piSessionRootCandidates(env: NodeJS.ProcessEnv = process.env, homeDir: string | null = null): VendorRoot[] {
  const home = resolveHomeDir(env, homeDir);
  const agentDirOverride = textOr(env?.PI_CODING_AGENT_DIR, null);
  const agentDir = agentDirOverride
    ? expandTilde(agentDirOverride, env, homeDir)
    : (home ? path.join(home, '.pi', 'agent') : '');
  const sessionDirOverride = textOr(env?.PI_CODING_AGENT_SESSION_DIR, null);
  const candidates: string[] = [];
  if (sessionDirOverride) {
    const expanded = expandTilde(sessionDirOverride, env, homeDir);
    if (expanded) candidates.push(expanded);
  }
  if (agentDir) candidates.push(path.join(agentDir, 'sessions'));
  return uniqueStrings(candidates).map((dir) => ({ dir, kind: 'active', home: agentDir || path.dirname(dir) }));
}

function codexRootCandidates(homes: string[]): VendorRoot[] {
  const candidates: VendorRoot[] = [];
  for (const home of homes) {
    candidates.push({ dir: path.join(home, 'sessions'), kind: 'active', home });
    candidates.push({ dir: path.join(home, 'archived_sessions'), kind: 'archived', home });
  }
  return candidates;
}

function codexFallbackRoots(homes: string[], survivingRoots: VendorRoot[]): VendorRoot[] {
  const covered = new Set(survivingRoots.map((root) => root.home));
  return homes.filter((home) => !covered.has(home)).map((home) => ({ dir: home, kind: 'flat', home }));
}

function sessionsRootCandidates(homes: string[]): VendorRoot[] {
  return homes.map((home) => ({ dir: path.join(home, 'sessions'), kind: 'active', home }));
}

const GROK_USAGE_FILENAME = 'updates.jsonl';

function isUsageFile(vendor: string, fileName: unknown): boolean {
  if (typeof fileName !== 'string') return false;
  if (vendor === 'grok') return fileName === GROK_USAGE_FILENAME;
  if (vendor === 'kimi') return fileName === KIMI_USAGE_FILENAME;
  if (vendor === 'antigravity') return fileName === ANTIGRAVITY_TRANSCRIPT_FILENAME;
  return fileName.endsWith('.jsonl');
}

function dedupeCodexFiles<T extends { file: string; kind: string }>(files: T[]): T[] {
  const byName = new Map<string, T>();
  for (const file of files) {
    const name = path.basename(file.file);
    const existing = byName.get(name);
    if (!existing) {
      byName.set(name, file);
      continue;
    }
    if (existing.kind === 'archived' && file.kind !== 'archived') byName.set(name, file);
  }
  return Array.from(byName.values());
}

function codexSessionIdFromPath(filePath: unknown): string | null {
  const base = path.basename(String(filePath || ''), '.jsonl');
  const match = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.exec(base);
  if (match) return match[1];
  return base || null;
}

export { expandTilde, decideFileRead, projectDirCandidates, resolveProjectsDirs, scopedScanRoots, splitLines, passOutcome, shouldPersistWarehouse, SCAN_SNAPSHOT_VERSION, SCAN_SNAPSHOT_INGEST_DIGEST, SCAN_SNAPSHOT_MIN_INTERVAL_MS, scanConfigKey, decodeScanSnapshotHeader, decodeSnapshotEntryBatch, snapshotEntryBatchText, snapshotTextOf, SNAPSHOT_ENTRY_BATCH_SIZE, shouldPersistSnapshot, continuationDelayMs, shouldEvaluateDespiteIoFailures, codexHomes, grokHomes, kimiHomes, antigravityBrainRoots, antigravityBrainRootCandidates, antigravityMetadataPathForBrainRoot, piSessionRootCandidates, codexRootCandidates, codexFallbackRoots, sessionsRootCandidates, codexSessionIdFromPath, dedupeCodexFiles, isUsageFile };
export type { UsageScanSnapshotHeader };
