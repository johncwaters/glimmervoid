import { createHash } from 'node:crypto';
import type fs from 'node:fs';
import path from 'node:path';

import { ANTIGRAVITY_TRANSCRIPT_SEGMENTS, parseAntigravityConversationMetadata } from './core/usage-antigravity-core.ts';
import { createdMsOf, isUsageFile, transcriptsInReadOrder } from './core/usage-ingest-core.ts';
import type { UsageVendor } from './core/usage-ingest-core.ts';
import {
  antigravityBrainRootCandidates,
  antigravityMetadataPathForBrainRoot,
  codexFallbackRoots,
  codexHomes,
  codexRootCandidates,
  projectDirCandidates,
  piSessionRootCandidates,
  resolveProjectsDirs,
  scopedScanRoots,
} from './core/usage-scan-core.ts';
import type { VendorRoot } from './core/usage-scan-core.ts';
import { piSettingsPath } from '../core/pi-paths-core.ts';
import type { LaneLog } from '../lanes/lane-log.ts';
import { errorMessage, isMissingFileError } from '../../shared/text.ts';

const NEWLINE = 0x0a;
const BLOCK_BYTES = 4 * 1024 * 1024;
const LONGEST_LINE_BYTES = 256 * 1024 * 1024;
const TAIL_BYTES = 1024;

type TranscriptFileSystem = Pick<typeof fs, 'promises' | 'statSync' | 'readdirSync' | 'readFileSync' | 'realpathSync' | 'openSync' | 'readSync' | 'closeSync'>;

interface FileAccess {
  fileSystem: TranscriptFileSystem;
  laneLog: LaneLog;
  ioFailures: number;
}

interface RootSettings {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  extraProjectsDirs: string[];
  vendors: { codex: boolean; antigravity: boolean; pi: boolean };
}

interface ScanRoot {
  vendor: UsageVendor;
  dir: string;
  kind: VendorRoot['kind'];
}

interface ScanRoots {
  roots: ScanRoot[];
  resolutionError: string | null;
}

interface ListedTranscript {
  vendor: UsageVendor;
  file: string;
  kind: VendorRoot['kind'];
  size: number;
  mtimeMs: number;
  createdMs: number;
}

interface ReadBlock {
  buffer: Buffer;
}

interface ReadProgress {
  lineStart: number;
  isFinished: boolean;
}

function newReadBlock(): ReadBlock {
  return { buffer: Buffer.allocUnsafe(BLOCK_BYTES) };
}

function noteFailure(access: FileAccess, message: string, failedPath: string, error: unknown): void {
  access.ioFailures += 1;
  access.laneLog.warn(message, { path: failedPath, error: errorMessage(error) });
}

async function directoriesAmong(access: FileAccess, candidates: readonly string[], failureMessage: string): Promise<Set<string>> {
  const directories = new Set<string>();
  for (const candidate of candidates) {
    try {
      const stats = await access.fileSystem.promises.stat(candidate);
      if (stats.isDirectory()) directories.add(candidate);
    } catch (error) {
      if (!isMissingFileError(error)) noteFailure(access, failureMessage, candidate, error);
    }
  }
  return directories;
}

async function claudeRootsOf(access: FileAccess, { env, homeDir, extraProjectsDirs }: RootSettings): Promise<ScanRoots> {
  const existingDirs = await directoriesAmong(access, projectDirCandidates(env, extraProjectsDirs, homeDir), 'project dir probe failed');
  try {
    const dirs = resolveProjectsDirs(env, extraProjectsDirs, (candidate) => existingDirs.has(candidate), homeDir);
    return { roots: dirs.map((dir) => ({ vendor: 'claude', dir, kind: 'active' })), resolutionError: null };
  } catch (error) {
    access.laneLog.warn('project dir resolution failed', { error: errorMessage(error) });
    return { roots: [], resolutionError: errorMessage(error) };
  }
}

async function existingVendorRoots(access: FileAccess, vendor: UsageVendor, candidates: readonly VendorRoot[]): Promise<ScanRoot[]> {
  const existingDirs = await directoriesAmong(access, candidates.map(({ dir }) => dir), 'vendor root probe failed');
  return candidates.filter(({ dir }) => existingDirs.has(dir)).map(({ dir, kind }) => ({ vendor, dir, kind }));
}

async function codexRootsOf(access: FileAccess, { env, homeDir }: RootSettings): Promise<ScanRoot[]> {
  const homes = codexHomes(env, homeDir);
  const candidates = codexRootCandidates(homes);
  const roots = await existingVendorRoots(access, 'codex', candidates);
  const existingDirs = new Set(roots.map(({ dir }) => dir));
  const fallbackCandidates = codexFallbackRoots(homes, candidates.filter(({ dir }) => existingDirs.has(dir)));
  return [...roots, ...await existingVendorRoots(access, 'codex', fallbackCandidates)];
}

async function piRootsOf(access: FileAccess, { env, homeDir }: RootSettings): Promise<ScanRoot[]> {
  const settingsText = await access.fileSystem.promises.readFile(piSettingsPath(env, homeDir), 'utf8').catch(() => '');
  return existingVendorRoots(access, 'pi', piSessionRootCandidates(env, homeDir, settingsText));
}

async function scanRootsOf(access: FileAccess, settings: RootSettings): Promise<ScanRoots> {
  const { roots: claudeRoots, resolutionError } = await claudeRootsOf(access, settings);
  const codexRoots = settings.vendors.codex ? await codexRootsOf(access, settings) : [];
  const antigravityRoots = settings.vendors.antigravity ? await existingVendorRoots(access, 'antigravity', antigravityBrainRootCandidates(settings.env, settings.homeDir)) : [];
  const piRoots = settings.vendors.pi ? await piRootsOf(access, settings) : [];
  return { roots: [...claudeRoots, ...codexRoots, ...antigravityRoots, ...piRoots], resolutionError };
}

function realDirOf({ fileSystem }: FileAccess, dir: string): string {
  try {
    return fileSystem.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function scopedRootsOf(access: FileAccess, scopeDirs: readonly string[], roots: readonly ScanRoot[]): ScanRoot[] | null {
  return scopedScanRoots(
    scopeDirs.map((dir) => ({ dir, realDir: realDirOf(access, dir) })),
    roots.map((root) => ({ ...root, realDir: realDirOf(access, root.dir) })),
  );
}

function directoryEntriesOf(access: FileAccess, folder: string, failureMessage: string): fs.Dirent[] {
  try {
    return access.fileSystem.readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (!isMissingFileError(error)) noteFailure(access, failureMessage, folder, error);
    return [];
  }
}

function listedTranscriptOf(access: FileAccess, { vendor, kind }: ScanRoot, file: string, failureMessage: string): ListedTranscript[] {
  try {
    const stats = access.fileSystem.statSync(file, { throwIfNoEntry: false });
    if (!stats?.isFile()) return [];
    return [{ vendor, file, kind, size: stats.size, mtimeMs: stats.mtimeMs, createdMs: createdMsOf(stats) }];
  } catch (error) {
    if (!isMissingFileError(error)) noteFailure(access, failureMessage, file, error);
    return [];
  }
}

function nestedTranscriptsOf(access: FileAccess, root: ScanRoot): ListedTranscript[] {
  const transcripts: ListedTranscript[] = [];
  const pendingFolders = [root.dir];
  while (pendingFolders.length > 0) {
    const folder = pendingFolders.pop() ?? root.dir;
    for (const entry of directoryEntriesOf(access, folder, 'readdir failed')) {
      const entryPath = path.join(folder, entry.name);
      if (entry.isDirectory()) pendingFolders.push(entryPath);
      if (entry.isFile() && isUsageFile(root.vendor, entry.name)) transcripts.push(...listedTranscriptOf(access, root, entryPath, 'stat failed'));
    }
  }
  return transcripts;
}

function antigravityTranscriptsOf(access: FileAccess, root: ScanRoot): ListedTranscript[] {
  return directoryEntriesOf(access, root.dir, 'antigravity readdir failed')
    .filter((conversation) => conversation.isDirectory())
    .flatMap(({ name }) => listedTranscriptOf(access, root, path.join(root.dir, name, ...ANTIGRAVITY_TRANSCRIPT_SEGMENTS), 'antigravity transcript probe failed'));
}

function listTranscripts(access: FileAccess, roots: readonly ScanRoot[]): ListedTranscript[] {
  return transcriptsInReadOrder(roots.flatMap((root) => (root.vendor === 'antigravity' ? antigravityTranscriptsOf(access, root) : nestedTranscriptsOf(access, root))));
}

function conversationMetadataOf({ fileSystem, laneLog }: FileAccess, metadataPath: string): Map<string, string> {
  try {
    return parseAntigravityConversationMetadata(fileSystem.readFileSync(metadataPath, 'utf8'));
  } catch (error) {
    if (!isMissingFileError(error)) laneLog.warn('antigravity metadata read failed', { path: metadataPath, error: errorMessage(error) });
    return new Map();
  }
}

function cwdByConversationOf(access: FileAccess, roots: readonly ScanRoot[]): Map<string, string> {
  const brainRoots = roots.filter(({ vendor }) => vendor === 'antigravity');
  return new Map(brainRoots.toReversed().flatMap(({ dir }) => [...conversationMetadataOf(access, antigravityMetadataPathForBrainRoot(dir))]));
}

function tailHashOf({ fileSystem }: FileAccess, file: string, endsAt: number): string | null {
  let descriptor: number | null = null;
  try {
    descriptor = fileSystem.openSync(file, 'r');
    const tail = Buffer.alloc(Math.min(TAIL_BYTES, endsAt));
    const readBytes = fileSystem.readSync(descriptor, tail, 0, tail.length, endsAt - tail.length);
    return createHash('sha256').update(tail.subarray(0, readBytes)).digest('hex');
  } catch {
    return null;
  } finally {
    if (descriptor !== null) fileSystem.closeSync(descriptor);
  }
}

function growBlock(block: ReadBlock, file: string): void {
  if (block.buffer.length >= LONGEST_LINE_BYTES) throw new Error(`a line in ${file} is longer than ${LONGEST_LINE_BYTES} bytes`);
  const grown = Buffer.allocUnsafe(block.buffer.length * 2);
  block.buffer.copy(grown);
  block.buffer = grown;
}

function* readWholeLines(access: FileAccess, { file, size }: ListedTranscript, block: ReadBlock, progress: ReadProgress): Generator<{ lines: Buffer; start: number }> {
  let descriptor: number | null = null;
  let filledBytes = 0;
  try {
    descriptor = access.fileSystem.openSync(file, 'r');
    while (progress.lineStart + filledBytes < size) {
      if (filledBytes === block.buffer.length) growBlock(block, file);
      const wantedBytes = Math.min(block.buffer.length - filledBytes, size - progress.lineStart - filledBytes);
      const readBytes = access.fileSystem.readSync(descriptor, block.buffer, filledBytes, wantedBytes, progress.lineStart + filledBytes);
      if (readBytes === 0) break;
      const heldBytes = filledBytes;
      filledBytes += readBytes;
      const lastNewline = block.buffer.lastIndexOf(NEWLINE, filledBytes - 1);
      if (lastNewline < heldBytes) continue;
      yield { lines: block.buffer.subarray(0, lastNewline + 1), start: progress.lineStart };
      block.buffer.copyWithin(0, lastNewline + 1, filledBytes);
      progress.lineStart += lastNewline + 1;
      filledBytes -= lastNewline + 1;
    }
    progress.isFinished = true;
  } catch (error) {
    if (!isMissingFileError(error)) noteFailure(access, 'read failed', file, error);
  } finally {
    if (descriptor !== null) access.fileSystem.closeSync(descriptor);
  }
}

export { cwdByConversationOf, listTranscripts, newReadBlock, readWholeLines, scanRootsOf, scopedRootsOf, tailHashOf };
export type { FileAccess, ListedTranscript, ReadBlock, ReadProgress, RootSettings, ScanRoot, TranscriptFileSystem };
