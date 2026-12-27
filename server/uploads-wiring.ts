import fs from 'node:fs';
import path from 'node:path';

import { glimmervoidStatePath } from './glimmervoid-state.ts';
import { pruneAgedFiles } from './prune-files.ts';
import { pruneLeftoverSessionTempFolders } from './session-temp/session-temp.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../shared/timer-deps.ts';
import type { ClearIntervalFn, SetIntervalFn } from '../shared/timer-deps.ts';

const RETIRED_SHOWN_FOLDER_NAME = 'shown';
const RETIRED_SHOWN_INDEX_FILENAME = 'index.json';
const RETIRED_SHOWN_STORE_FILE_RE = /^(index\.json(\.[0-9a-f]{8}\.tmp)?|\.incoming-[0-9a-f]{16}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}\.(png|jpg|gif|webp|svg|mp4|webm|html)(\.thumb\.webp)?)$/;
const UPLOAD_RETAIN_DAYS = 1;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function isMissingOrNotEmpty(error: NodeJS.ErrnoException): boolean {
  return error.code === 'ENOENT' || error.code === 'ENOTEMPTY';
}

async function removeRetiredShownSessionFolder(sessionFolder: string): Promise<void> {
  const fileNames = await fs.promises.readdir(sessionFolder);
  if (!fileNames.includes(RETIRED_SHOWN_INDEX_FILENAME)) return;
  const storeFileNames = fileNames.filter((fileName) => RETIRED_SHOWN_STORE_FILE_RE.test(fileName));
  await Promise.all(storeFileNames.map((fileName) => fs.promises.rm(path.join(sessionFolder, fileName), { force: true })));
  await fs.promises.rmdir(sessionFolder).catch((error: NodeJS.ErrnoException) => { if (!isMissingOrNotEmpty(error)) throw error; });
}

async function removeRetiredShownFiles(shownRoot: string): Promise<void> {
  const entries = await fs.promises.readdir(shownRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.isDirectory()) await removeRetiredShownSessionFolder(path.join(shownRoot, entry.name));
  }
  await fs.promises.rmdir(shownRoot).catch((error: NodeJS.ErrnoException) => { if (!isMissingOrNotEmpty(error)) throw error; });
}

function createUploadsWiring({
  stateRoot,
  liveSessionIds,
  setIntervalFn = DEFAULT_TIMER_FNS.setIntervalFn,
  clearIntervalFn = DEFAULT_TIMER_FNS.clearIntervalFn,
}: {
  stateRoot?: string;
  liveSessionIds: () => Set<string>;
  setIntervalFn?: SetIntervalFn;
  clearIntervalFn?: ClearIntervalFn;
}) {
  const uploadsRoot = uploadsRootOf(stateRoot);
  let timer: NodeJS.Timeout | null = null;
  async function prune(): Promise<void> {
    const retainedSessionIds = liveSessionIds();
    await pruneAgedFiles({
      directory: uploadsRoot,
      suffixes: [''],
      retainDays: UPLOAD_RETAIN_DAYS,
      entryMode: 'directory',
      isRetainedId: (id) => retainedSessionIds.has(id),
      fsPromises: fs.promises,
    });
    await pruneLeftoverSessionTempFolders(path.dirname(uploadsRoot), retainedSessionIds);
  }
  async function start(): Promise<void> {
    if (timer) return;
    await fs.promises.mkdir(uploadsRoot, { recursive: true, mode: 0o700 });
    await prune();
    timer = setIntervalFn(() => { void prune(); }, PRUNE_INTERVAL_MS);
    unrefTimer(timer);
    await removeRetiredShownFiles(glimmervoidStatePath(RETIRED_SHOWN_FOLDER_NAME, stateRoot));
  }
  function stop(): void {
    if (!timer) return;
    clearIntervalFn(timer);
    timer = null;
  }
  return { start, stop, prune };
}

function uploadsRootOf(stateRoot?: string): string {
  return glimmervoidStatePath('uploads', stateRoot);
}

function sessionUploadsDirectory(sessionId: string, stateRoot?: string): string {
  return path.join(uploadsRootOf(stateRoot), sessionId);
}

export { createUploadsWiring, sessionUploadsDirectory };
