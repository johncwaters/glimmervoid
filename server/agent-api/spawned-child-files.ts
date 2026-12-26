import fs from 'node:fs';
import path from 'node:path';

import { SpawnedChildFile } from '../../shared/contracts/spawned-children.ts';
import type { StoredSpawnedChild } from '../../shared/contracts/spawned-children.ts';
import { nextBackoffMs } from '../../shared/backoff.ts';
import { isRecord } from '../../shared/coerce.ts';
import { errorMessage, isMissingFileError } from '../../shared/text.ts';
import { jsonStateLoadError, loadJsonStateFileSync, writeJsonAtomic } from '../json-file.ts';
import { migrateSavedProjects } from '../config/project-migrations.ts';
import { configOwnedKeys } from '../machines/core/config-owned-keys.ts';
import { createKeyedSerialQueue } from '../spawn-gate.ts';

const FILE_SUFFIX = '.json';
const MAX_WRITE_RETRIES = 10;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 120_000;

interface SpawnedChildFilesOptions {
  folderPath: string;
  configPath: string;
  snapshotOf: (childId: string) => StoredSpawnedChild | null;
  logger: Pick<Console, 'warn'>;
}

function parseSpawnedChildFile(raw: unknown): SpawnedChildFile {
  if (isRecord(raw) && isRecord(raw.child)) migrateSavedProjects({ projects: [raw.child.project] });
  return SpawnedChildFile.parse(raw);
}

function createWriteFailures({ filePathOf, retry, logger }: { filePathOf: (childId: string) => string; retry: (childId: string) => void; logger: SpawnedChildFilesOptions['logger'] }) {
  const failedWriteByChildId = new Map<string, { count: number; reason: string }>();
  const retryTimerByChildId = new Map<string, NodeJS.Timeout>();
  let isStopped = false;

  function noteWritten(childId: string): void {
    if (failedWriteByChildId.delete(childId)) logger.warn(`[spawned-children] ${filePathOf(childId)} is saved again`);
  }

  function noteWriteFailed(childId: string, error: unknown): void {
    const failedWriteCount = (failedWriteByChildId.get(childId)?.count ?? 0) + 1;
    failedWriteByChildId.set(childId, { count: failedWriteCount, reason: errorMessage(error) });
    if (failedWriteCount === 1) logger.warn(`[spawned-children] ${filePathOf(childId)} cannot be written, so a restart may lose what this session did since: ${errorMessage(error)}`);
    if (isStopped || failedWriteCount > MAX_WRITE_RETRIES) return;
    clearTimeout(retryTimerByChildId.get(childId));
    const retryTimer = setTimeout(() => retry(childId), nextBackoffMs({ attempt: failedWriteCount, baseMs: RETRY_BASE_MS, maxMs: RETRY_MAX_MS, jitter: 'none' }));
    retryTimer.unref();
    retryTimerByChildId.set(childId, retryTimer);
  }

  function stopRetrying(): void {
    isStopped = true;
    for (const retryTimer of retryTimerByChildId.values()) clearTimeout(retryTimer);
  }

  return { noteWritten, noteWriteFailed, stopRetrying, failedIds: () => [...failedWriteByChildId.keys()], reasonOf: (childId: string): string | null => failedWriteByChildId.get(childId)?.reason ?? null };
}

function createSpawnedChildFiles({ folderPath, configPath, snapshotOf, logger }: SpawnedChildFilesOptions) {
  const { keyOf } = configOwnedKeys(configPath);
  const filePathOf = (childId: string): string => path.join(folderPath, `${keyOf(childId)}${FILE_SUFFIX}`);
  const ownFolderPath = path.dirname(filePathOf('any'));
  const writeQueue = createKeyedSerialQueue();
  const queuedChildIds = new Set<string>();
  const latestWriteByChildId = new Map<string, Promise<void>>();
  const failures = createWriteFailures({ filePathOf, retry: save, logger });

  function listFileNames(): string[] {
    try {
      return fs.readdirSync(ownFolderPath, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(FILE_SUFFIX)).map(({ name }) => name);
    } catch (error) {
      if (!isMissingFileError(error)) logger.warn(`[spawned-children] ${ownFolderPath} cannot be read, so no spawned session comes back: ${errorMessage(error)}`);
      return [];
    }
  }

  function load(): StoredSpawnedChild[] {
    return listFileNames().flatMap((fileName) => {
      const filePath = path.join(ownFolderPath, fileName);
      const outcome = loadJsonStateFileSync({ filePath, parse: parseSpawnedChildFile, quarantine: false });
      if (outcome.status === 'loaded') return [outcome.value.child];
      logger.warn(`[spawned-children] ${filePath} cannot be read, so its session does not come back: ${errorMessage(jsonStateLoadError(outcome))}`);
      return [];
    });
  }

  async function writeLatest(childId: string): Promise<void> {
    queuedChildIds.delete(childId);
    const child = snapshotOf(childId);
    if (child === null) {
      await fs.promises.rm(filePathOf(childId), { force: true });
      return;
    }
    const file: SpawnedChildFile = { version: 1, child };
    await writeJsonAtomic(filePathOf(childId), file, { mkdir: true, mode: 0o600 });
  }

  function save(childId: string): void {
    if (queuedChildIds.has(childId)) return;
    queuedChildIds.add(childId);
    const write = writeQueue.run(childId, () => writeLatest(childId))
      .then(() => failures.noteWritten(childId), (error: unknown) => failures.noteWriteFailed(childId, error))
      .finally(() => { if (latestWriteByChildId.get(childId) === write) latestWriteByChildId.delete(childId); });
    latestWriteByChildId.set(childId, write);
  }

  async function settle(): Promise<void> {
    failures.stopRetrying();
    await Promise.all(latestWriteByChildId.values());
    for (const childId of failures.failedIds()) save(childId);
    await Promise.all(latestWriteByChildId.values());
  }

  async function saveProblemOf(childId: string): Promise<string | null> {
    await latestWriteByChildId.get(childId);
    return failures.reasonOf(childId);
  }

  return { load, save, saveProblemOf, settle };
}

export { createSpawnedChildFiles };
