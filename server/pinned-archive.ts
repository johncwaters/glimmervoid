import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import zlib from 'node:zlib';

import { clock } from '../shared/clock.ts';
import { PinnedArchive, isScriptFileName } from '../shared/contracts/pinned-archive.ts';
import type { PinnedAsset } from '../shared/contracts/pinned-archive.ts';
import { errorMessage } from '../shared/text.ts';
import { runCommand } from './git/git-exec.ts';

type ArchiveOutcome = { ok: true; executablePath: string } | { ok: false; reason: string };

type StagedOutcome = { ok: true } | { ok: false; reason: string };

interface ResolvedArchive {
  archive: PinnedArchive;
  pinned: PinnedAsset;
  installDir: string;
  executablePath: string;
}

const DEFAULT_ALLOWED_URL_PREFIXES = ['https://github.com/'];
const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const PIN_HASH_LENGTH = 12;
const READY_MARKER = '.glimmervoid-ready';
const STAGING_FOLDER = '.staging';

function hostKey(): string {
  return `${process.platform}-${process.arch}`;
}

function tarCommand(): string {
  if (process.platform !== 'win32') return 'tar';
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
}

function stagingDirOf(rootDir: string): string {
  return path.join(rootDir, STAGING_FOLDER);
}

function readyMarkerPathOf(installDir: string): string {
  return path.join(installDir, READY_MARKER);
}

function hasReadyMarker(installDir: string): Promise<boolean> {
  return fsp.access(readyMarkerPathOf(installDir)).then(() => true, () => false);
}

function executableNameOf(archive: PinnedArchive): string {
  if (process.platform !== 'win32' || isScriptFileName(archive.executable)) return archive.executable;
  return `${archive.executable}.exe`;
}

function installDirOf(rootDir: string, archive: PinnedArchive, pinned: PinnedAsset): string {
  return path.join(rootDir, archive.name, `${archive.version}-${pinned.sha256.slice(0, PIN_HASH_LENGTH)}`);
}

function resolvedArchiveOf(rootDir: string, candidate: unknown): ResolvedArchive | string {
  const parsed = PinnedArchive.safeParse(candidate);
  if (!parsed.success) return `the pinned archive is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'archive'}: ${issue.message}`).join('; ')}`;
  const archive = parsed.data;
  const pinned = archive.assetByHost[hostKey()];
  if (!pinned) return `${archive.name} ships no build for ${hostKey()}`;
  const installDir = installDirOf(rootDir, archive, pinned);
  return { archive, pinned, installDir, executablePath: path.join(installDir, executableNameOf(archive)) };
}

function isTarOrZip(asset: string): boolean {
  return asset.endsWith('.tar.gz') || asset.endsWith('.tgz') || asset.endsWith('.zip');
}

async function sweepStaleFolders(parentDir: string, olderThanMs: number): Promise<void> {
  const entries = await fsp.readdir(parentDir, { withFileTypes: true }).catch(() => []);
  const cutoffMs = clock.nowMs() - olderThanMs;
  for (const entry of entries) {
    const entryPath = path.join(parentDir, entry.name);
    const stats = await fsp.stat(entryPath).catch(() => null);
    if (stats && stats.mtimeMs < cutoffMs) await fsp.rm(entryPath, { recursive: true, force: true }).catch(() => {});
  }
}

async function installThroughStaging(rootDir: string, installDir: string, deadlineMs: number, stageInto: (stagingDir: string) => Promise<string | null>): Promise<StagedOutcome> {
  await sweepStaleFolders(stagingDirOf(rootDir), deadlineMs * 2);
  const stagingDir = path.join(stagingDirOf(rootDir), crypto.randomUUID());
  await fsp.mkdir(stagingDir, { recursive: true });
  try {
    const failure = await stageInto(stagingDir);
    if (failure) return { ok: false, reason: failure };
    await fsp.writeFile(readyMarkerPathOf(stagingDir), '');
    await fsp.rm(installDir, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(installDir), { recursive: true });
    await fsp.rename(stagingDir, installDir);
    return { ok: true };
  } finally {
    await fsp.rm(stagingDir, { recursive: true, force: true });
  }
}

async function downloadVerified(assetUrl: string, pinned: PinnedAsset, downloadPath: string, deadlineMs: number, maxDownloadBytes: number): Promise<string | null> {
  const response = await fetch(assetUrl, { signal: AbortSignal.timeout(deadlineMs) }).catch((error: unknown) => errorMessage(error));
  if (typeof response === 'string') return `${assetUrl} could not be fetched: ${response}`;
  if (!response.ok || !response.body) return `${assetUrl} answered ${response.status}`;
  const digest = crypto.createHash('sha256');
  const ceilingBytes = pinned.bytes ?? maxDownloadBytes;
  const hashedChunks = async function* (chunks: AsyncIterable<Buffer>) {
    let receivedBytes = 0;
    for await (const chunk of chunks) {
      receivedBytes += chunk.length;
      if (receivedBytes > ceilingBytes) throw new Error(`more than the ceiling of ${ceilingBytes} bytes arrived`);
      digest.update(chunk);
      yield chunk;
    }
  };
  const streamFailure = await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), hashedChunks, fs.createWriteStream(downloadPath)).then(() => null, (error: unknown) => errorMessage(error));
  if (streamFailure) {
    await fsp.rm(downloadPath, { force: true });
    return `${assetUrl} could not be downloaded: ${streamFailure}`;
  }
  const actualSha256 = digest.digest('hex');
  if (actualSha256 === pinned.sha256) return null;
  await fsp.rm(downloadPath, { force: true });
  return `${pinned.asset} has sha256 ${actualSha256}, pinned ${pinned.sha256}`;
}

async function unpackInto(stagingDir: string, asset: string, downloadPath: string, executablePath: string, deadlineMs: number): Promise<string | null> {
  if (!isTarOrZip(asset)) {
    const gunzipFailure = await pipeline(fs.createReadStream(downloadPath), zlib.createGunzip(), fs.createWriteStream(executablePath)).then(() => null, (error: unknown) => errorMessage(error));
    await fsp.rm(downloadPath, { force: true });
    return gunzipFailure ? `unpacking ${asset} failed: ${gunzipFailure}` : null;
  }
  const unpacked = await runCommand(tarCommand(), ['-xf', downloadPath, '-C', stagingDir], { timeoutMs: deadlineMs });
  await fsp.rm(downloadPath, { force: true });
  return unpacked.ok ? null : `unpacking ${asset} failed: ${unpacked.err}`;
}

async function stageArchive({ archive, pinned }: ResolvedArchive, stagingDir: string, deadlineMs: number, maxDownloadBytes: number): Promise<string | null> {
  const downloadPath = path.join(stagingDir, pinned.asset);
  const executablePath = path.join(stagingDir, executableNameOf(archive));
  const downloadFailure = await downloadVerified(`${archive.urlPrefix}${pinned.asset}`, pinned, downloadPath, deadlineMs, maxDownloadBytes);
  if (downloadFailure) return downloadFailure;
  const unpackFailure = await unpackInto(stagingDir, pinned.asset, downloadPath, executablePath, deadlineMs);
  if (unpackFailure) return unpackFailure;
  const isUnpacked = await fsp.access(executablePath).then(() => true, () => false);
  if (!isUnpacked) return `${pinned.asset} holds no ${executableNameOf(archive)}`;
  await fsp.chmod(executablePath, 0o755);
  return null;
}

function createPinnedArchiveStore(rootDir: string, { allowedUrlPrefixes = DEFAULT_ALLOWED_URL_PREFIXES, maxDownloadBytes = DEFAULT_MAX_DOWNLOAD_BYTES }: { allowedUrlPrefixes?: readonly string[]; maxDownloadBytes?: number } = {}) {
  const fetchingByInstallDir = new Map<string, Promise<ArchiveOutcome>>();

  function readyExecutablePath(archive: PinnedArchive): string | null {
    const resolved = resolvedArchiveOf(rootDir, archive);
    if (typeof resolved === 'string') return null;
    return fs.existsSync(readyMarkerPathOf(resolved.installDir)) ? resolved.executablePath : null;
  }

  async function provision(resolved: ResolvedArchive, deadlineMs: number): Promise<ArchiveOutcome> {
    const { urlPrefix } = resolved.archive;
    if (!allowedUrlPrefixes.some((allowedPrefix) => urlPrefix.startsWith(allowedPrefix))) return { ok: false, reason: `${urlPrefix} is not an allowed download origin` };
    if (await hasReadyMarker(resolved.installDir)) return { ok: true, executablePath: resolved.executablePath };
    const installed = await installThroughStaging(rootDir, resolved.installDir, deadlineMs, (stagingDir) => stageArchive(resolved, stagingDir, deadlineMs, maxDownloadBytes));
    return installed.ok ? { ok: true, executablePath: resolved.executablePath } : installed;
  }

  function ensure(archive: PinnedArchive, { deadlineMs }: { deadlineMs: number }): Promise<ArchiveOutcome> {
    const resolved = resolvedArchiveOf(rootDir, archive);
    if (typeof resolved === 'string') return Promise.resolve({ ok: false, reason: resolved });
    const current = fetchingByInstallDir.get(resolved.installDir);
    if (current) return current;
    const fetching = provision(resolved, deadlineMs)
      .catch((error: unknown) => ({ ok: false as const, reason: errorMessage(error) }))
      .finally(() => fetchingByInstallDir.delete(resolved.installDir));
    fetchingByInstallDir.set(resolved.installDir, fetching);
    return fetching;
  }

  async function removeOtherInstalls(archive: PinnedArchive): Promise<void> {
    const resolved = resolvedArchiveOf(rootDir, archive);
    if (typeof resolved === 'string') return;
    const archiveDir = path.dirname(resolved.installDir);
    const entries = await fsp.readdir(archiveDir).catch(() => []);
    for (const entryName of entries) {
      const entryPath = path.join(archiveDir, entryName);
      if (entryPath === resolved.installDir || fetchingByInstallDir.has(entryPath)) continue;
      await fsp.rm(entryPath, { recursive: true, force: true }).catch(() => {});
    }
  }

  return { readyExecutablePath, ensure, removeOtherInstalls };
}

type PinnedArchiveStore = ReturnType<typeof createPinnedArchiveStore>;

export { createPinnedArchiveStore, hasReadyMarker, hostKey, installThroughStaging, sweepStaleFolders, tarCommand };
export type { PinnedArchiveStore };
