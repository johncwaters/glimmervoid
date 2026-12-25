import { NO_KEPT_VIEWS } from './core/kept-views-core.ts';
import type { KeptViews } from './core/kept-views-core.ts';
import { createKeptViewsWriter, readKeptViewsFolder } from './kept-views-files.ts';
import type { KeptViewsLogger, SavedKeptViews } from './kept-views-files.ts';

const NOTHING_SAVED: SavedKeptViews = { keptBySessionId: new Map(), unreadSessionIds: new Set(), isFolderRead: true };

export function createKeptViewsStore({ folder, logger }: { folder: string | null; logger: KeptViewsLogger }) {
  const { keptBySessionId: savedBySessionId, unreadSessionIds, isFolderRead } = folder === null ? NOTHING_SAVED : readKeptViewsFolder(folder, logger);
  const keptBySessionId = new Map(savedBySessionId);
  const writer = folder === null || !isFolderRead ? null : createKeptViewsWriter({ folder, logger, keptOf: (sessionId) => keptBySessionId.get(sessionId) });

  function saveSoon(sessionId: string): void {
    if (!unreadSessionIds.has(sessionId)) writer?.saveSoon(sessionId);
  }

  function set(sessionId: string, kept: KeptViews): void {
    keptBySessionId.set(sessionId, kept);
    saveSoon(sessionId);
  }

  function remove(sessionId: string): boolean {
    const isKept = keptBySessionId.delete(sessionId);
    if (isKept) saveSoon(sessionId);
    return isKept;
  }

  return {
    keptOf: (sessionId: string): KeptViews => keptBySessionId.get(sessionId) ?? NO_KEPT_VIEWS,
    set,
    remove,
    entries: (): [string, KeptViews][] => [...keptBySessionId],
    isEveryFileRead: isFolderRead && unreadSessionIds.size === 0,
    stop: async (): Promise<void> => { await writer?.stop(); },
  };
}
