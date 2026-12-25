import fs from 'node:fs';
import path from 'node:path';

import { createCoalescedTimer } from '../../shared/coalesce-timer.ts';
import { errorMessage, isMissingFileError } from '../../shared/text.ts';
import { loadJsonStateFileSync, writeJsonAtomic } from '../json-file.ts';
import { createKeyedSerialQueue } from '../spawn-gate.ts';
import { readKeptViews } from './core/kept-views-core.ts';
import type { KeptViews } from './core/kept-views-core.ts';

const SAVE_DELAY_MS = 200;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

type KeptViewsLogger = Pick<Console, 'warn'>;
type SavedKeptViews = { keptBySessionId: Map<string, KeptViews>; unreadSessionIds: Set<string>; isFolderRead: boolean };

interface KeptViewsWriter {
  saveSoon: (sessionId: string) => void;
  stop: () => Promise<void>;
}

interface KeptViewsWriterDependencies {
  folder: string;
  logger: KeptViewsLogger;
  keptOf: (sessionId: string) => KeptViews | undefined;
}

function fileOf(folder: string, sessionId: string): string {
  return path.join(folder, `${sessionId}.json`);
}

function savedFileNames(folder: string, logger: KeptViewsLogger): string[] | null {
  try {
    return fs.readdirSync(folder);
  } catch (error) {
    if (isMissingFileError(error)) return [];
    logger.warn(`[display] kept views cannot be read, so none are saved until the next start: ${errorMessage(error)}`);
    return null;
  }
}

function readKeptViewsFolder(folder: string, logger: KeptViewsLogger): SavedKeptViews {
  const fileNames = savedFileNames(folder, logger);
  const saved: SavedKeptViews = { keptBySessionId: new Map(), unreadSessionIds: new Set(), isFolderRead: fileNames !== null };
  for (const fileName of fileNames ?? []) {
    const { name: sessionId, ext } = path.parse(fileName);
    if (ext !== '.json' || !SAFE_SESSION_ID.test(sessionId)) continue;
    const loaded = loadJsonStateFileSync({ filePath: fileOf(folder, sessionId), parse: readKeptViews });
    switch (loaded.status) {
      case 'loaded':
        saved.keptBySessionId.set(sessionId, loaded.value.kept);
        if (loaded.value.droppedCount > 0) logger.warn(`[display] ${loaded.value.droppedCount} kept view(s) of ${sessionId} no longer parse, so they are dropped`);
        break;
      case 'unreadable':
        saved.unreadSessionIds.add(sessionId);
        logger.warn(`[display] the kept views of ${sessionId} cannot be read, so its new views are not saved until the next start: ${errorMessage(loaded.error)}`);
        break;
      case 'quarantined':
        logger.warn(`[display] the kept views of ${sessionId} do not parse, so they were set aside in ${loaded.movedTo}`);
        break;
      default:
    }
  }
  return saved;
}

function createKeptViewsWriter({ folder, logger, keptOf }: KeptViewsWriterDependencies): KeptViewsWriter {
  const unsavedSessionIds = new Set<string>();
  const pendingWrites = new Set<Promise<void>>();
  const queue = createKeyedSerialQueue();
  const saveTimer = createCoalescedTimer({ mode: 'leading', delayMs: SAVE_DELAY_MS, run: saveUnsaved });

  function runInOrder(sessionId: string, work: () => Promise<void>): void {
    const pendingWrite = queue.run(sessionId, work).catch((error: unknown) => {
      logger.warn(`[display] the kept views of ${sessionId} were not saved: ${errorMessage(error)}`);
      unsavedSessionIds.add(sessionId);
    }).finally(() => pendingWrites.delete(pendingWrite));
    pendingWrites.add(pendingWrite);
  }

  async function writeLatest(sessionId: string): Promise<void> {
    const kept = keptOf(sessionId);
    if (kept === undefined) {
      await fs.promises.rm(fileOf(folder, sessionId), { force: true });
      return;
    }
    await writeJsonAtomic(fileOf(folder, sessionId), kept, { mkdir: true, mode: 0o600 });
  }

  function saveUnsaved(): void {
    const sessionIds = [...unsavedSessionIds];
    unsavedSessionIds.clear();
    for (const sessionId of sessionIds) runInOrder(sessionId, () => writeLatest(sessionId));
  }

  function saveSoon(sessionId: string): void {
    if (!SAFE_SESSION_ID.test(sessionId)) return;
    unsavedSessionIds.add(sessionId);
    saveTimer.schedule();
  }

  async function stop(): Promise<void> {
    saveTimer.cancel();
    saveUnsaved();
    await Promise.all(pendingWrites);
  }

  return { saveSoon, stop };
}

export { createKeptViewsWriter, readKeptViewsFolder };
export type { KeptViewsLogger, SavedKeptViews };
