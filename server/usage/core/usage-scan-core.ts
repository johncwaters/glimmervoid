import path from 'node:path';
import { codexHomes, configDirOverride, expandTilde, normalizeHomeCandidates, projectDirCandidates, resolveHomeDir } from '../../core/claude-config-paths-core.ts';
import { piSessionRoots } from '../../core/pi-paths-core.ts';
import { nextBackoffMs } from '../../../shared/backoff.ts';
import { textOr } from '../../../shared/coerce.ts';
import { USAGE_INGEST_DIGEST } from './usage-ingest-core.ts';
import { isPathInside } from '../../../shared/paths.ts';

export type PassOutcome = 'complete' | 'byte-limited' | 'io-failed';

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

function passOutcome(
  { byteLimited, ioFailures }: { byteLimited: boolean; ioFailures: number },
): PassOutcome {
  if (byteLimited) return 'byte-limited';
  if (ioFailures > 0) return 'io-failed';
  return 'complete';
}

const LONGEST_MONTH_DAYS = 31;

function daysOfEntriesToKeep({ retainDays, monthlyUsd }: { retainDays: number; monthlyUsd: number | null }): number {
  return monthlyUsd === null ? retainDays : Math.max(retainDays, LONGEST_MONTH_DAYS);
}

function usageStoreKey(
  { vendors, extraProjectsDirs, keptDays, env, homeDir }: {
    vendors: { codex: boolean; antigravity: boolean; pi: boolean };
    extraProjectsDirs: string[];
    keptDays: number;
    env: NodeJS.ProcessEnv;
    homeDir: string;
  },
): string {
  return JSON.stringify({
    ingestDigest: USAGE_INGEST_DIGEST,
    codex: vendors.codex,
    antigravity: vendors.antigravity,
    pi: vendors.pi,
    claudeRoots: projectDirCandidates(env, extraProjectsDirs, homeDir),
    codexHomes: codexHomes(env, homeDir),
    antigravityBrainRoots: antigravityBrainRoots(env, homeDir),
    piSessionRoots: piSessionRoots(env, homeDir, ''),
    keptDays,
  });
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

function piSessionRootCandidates(env: NodeJS.ProcessEnv, homeDir: string, settingsText: string): VendorRoot[] {
  return piSessionRoots(env, homeDir, settingsText).map((dir) => ({ dir, kind: 'active', home: path.dirname(dir) }));
}

function antigravityMetadataPathForBrainRoot(brainRoot: string): string {
  return path.join(path.dirname(brainRoot), 'cache', 'conversation_metadata.json');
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

export { antigravityBrainRootCandidates, antigravityBrainRoots, antigravityMetadataPathForBrainRoot, codexFallbackRoots, codexHomes, codexRootCandidates, continuationDelayMs, daysOfEntriesToKeep, expandTilde, passOutcome, piSessionRootCandidates, projectDirCandidates, resolveProjectsDirs, scopedScanRoots, usageStoreKey };
