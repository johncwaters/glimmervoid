import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { chmod, lstat, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { errorCode, errorMessage, isMissingFileError } from '../shared/text.ts';
import { createKeyedSerialQueue } from './spawn-gate.ts';

const TRASH_FOLDER_PREFIX = '.deleting-';
const PERMISSION_ERROR_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM']);
const OWNER_FULL_ACCESS = 0o700;
const RETRY_DELAYS_MS = [0, 100, 200, 400, 800];

const trashPassByParent = createKeyedSerialQueue();

function trashFolderPrefixFor(label: string): string {
  return `${TRASH_FOLDER_PREFIX}${label}-`;
}

function isTrashFolderName(entryName: string): boolean {
  return entryName.startsWith(TRASH_FOLDER_PREFIX);
}

function trashFolderPathFor(folder: string, label: string): string {
  return path.join(path.dirname(folder), `${trashFolderPrefixFor(label)}${path.basename(folder)}-${randomUUID()}`);
}

function moveFolderToTrashSync(folder: string, label: string): string | null {
  const trashFolder = trashFolderPathFor(folder, label);
  try {
    renameSync(folder, trashFolder);
    return trashFolder;
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

async function moveFolderToTrash(folder: string, label: string): Promise<string | null> {
  const trashFolder = trashFolderPathFor(folder, label);
  try {
    await rename(folder, trashFolder);
    return trashFolder;
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function whenMissing<Fallback>(fallback: Fallback): (error: unknown) => Fallback {
  return (error) => {
    if (isMissingFileError(error)) return fallback;
    throw error;
  };
}

async function makeDirectoriesWritable(folder: string): Promise<void> {
  const pendingDirectories = [folder];
  for (let directory = pendingDirectories.pop(); directory !== undefined; directory = pendingDirectories.pop()) {
    const directoryStat = await lstat(directory).catch(whenMissing(null));
    if (!directoryStat?.isDirectory()) continue;
    await chmod(directory, directoryStat.mode | OWNER_FULL_ACCESS).catch(whenMissing(undefined));
    const entries = await readdir(directory, { withFileTypes: true }).catch(whenMissing([]));
    for (const entry of entries) {
      if (entry.isDirectory()) pendingDirectories.push(path.join(directory, entry.name));
    }
  }
}

async function removeTreeOneEntryAtATime(folder: string, lastEntryName?: string): Promise<void> {
  const folderStat = await lstat(folder).catch(whenMissing(null));
  if (!folderStat?.isDirectory()) return rm(folder, { force: true });
  const entries = await readdir(folder, { withFileTypes: true }).catch(whenMissing([]));
  const failures: unknown[] = [];
  for (const entry of entries) {
    if (entry.name === lastEntryName) continue;
    const entryPath = path.join(folder, entry.name);
    const removal = entry.isDirectory() ? removeTreeOneEntryAtATime(entryPath) : rm(entryPath, { force: true });
    await removal.catch((error: unknown) => { failures.push(error); });
  }
  if (failures.length > 0) throw failures[0];
  if (lastEntryName !== undefined) await rm(path.join(folder, lastEntryName), { force: true });
  await rmdir(folder).catch(whenMissing(undefined));
}

async function removeFolderTree(folder: string, { lastEntryName }: { lastEntryName?: string } = {}): Promise<void> {
  for (const retryDelayMs of RETRY_DELAYS_MS) {
    try {
      await removeTreeOneEntryAtATime(folder, lastEntryName);
      return;
    } catch (error) {
      if (PERMISSION_ERROR_CODES.has(errorCode(error) ?? '')) await makeDirectoriesWritable(folder);
    }
    await sleep(retryDelayMs);
  }
  await removeTreeOneEntryAtATime(folder, lastEntryName);
}

async function deleteTrashFolder(folder: string, log: Pick<Console, 'warn'>): Promise<void> {
  await removeFolderTree(folder).catch((error: unknown) => {
    log.warn(`[trash] could not delete ${folder}: ${errorMessage(error)}`);
  });
}

function deleteLeftoverTrash(parent: string, label: string, log: Pick<Console, 'warn'>): Promise<void> {
  return trashPassByParent.run(parent, () => runTrashPass(parent, label, log));
}

async function runTrashPass(parent: string, label: string, log: Pick<Console, 'warn'>): Promise<void> {
  const prefix = trashFolderPrefixFor(label);
  const entryNames = await readdir(parent).catch(() => []);
  for (const entryName of entryNames) {
    if (!entryName.startsWith(prefix)) continue;
    await deleteTrashFolder(path.join(parent, entryName), log);
  }
}

export { deleteLeftoverTrash, isTrashFolderName, moveFolderToTrash, moveFolderToTrashSync, removeFolderTree };
