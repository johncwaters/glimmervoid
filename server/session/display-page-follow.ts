import { createCoalescedTimer } from '../../shared/coalesce-timer.ts';
import { errorMessage } from '../../shared/text.ts';
import { watchPath } from '../path-watch.ts';

const PAGE_REFRESH_DELAY_MS = 200;
const PAGE_RETRY_DELAY_MS = 2000;
const PAGE_RETRIES_MAX = 5;

interface FollowedPage {
  elementId: string;
  filePaths: readonly string[];
}

interface PageFollow {
  watchFiles: (filePaths: readonly string[]) => void;
  refreshSoon: () => void;
  stop: () => void;
}

interface DisplayPageFollowDependencies {
  refreshPage: (sessionId: string, elementId: string) => Promise<void>;
  logger: Pick<Console, 'warn'>;
}

export function createDisplayPageFollow({ refreshPage, logger }: DisplayPageFollowDependencies) {
  const followByElementIdBySessionId = new Map<string, Map<string, PageFollow>>();
  let isStopped = false;

  function startFollow(sessionId: string, elementId: string): PageFollow {
    const stopWatchingByFilePath = new Map<string, () => void>();
    let isRefreshing = false;
    let remainingRetries = PAGE_RETRIES_MAX;
    const refreshTimer = createCoalescedTimer({ mode: 'leading', delayMs: PAGE_REFRESH_DELAY_MS, run: refresh });
    const retryTimer = createCoalescedTimer({ mode: 'leading', delayMs: PAGE_RETRY_DELAY_MS, run: refresh });

    function refresh(): void {
      if (isRefreshing) {
        refreshTimer.schedule();
        return;
      }
      isRefreshing = true;
      void refreshPage(sessionId, elementId).then(() => { remainingRetries = PAGE_RETRIES_MAX; }, (refreshError: unknown) => {
        logger.warn(`[display] cannot refresh a page of ${sessionId}: ${errorMessage(refreshError)}`);
        if (remainingRetries === 0) return;
        remainingRetries -= 1;
        retryTimer.schedule();
      }).finally(() => { isRefreshing = false; });
    }

    function watchFiles(filePaths: readonly string[]): void {
      const followedFilePaths = new Set(filePaths);
      for (const [filePath, stopWatching] of stopWatchingByFilePath) {
        if (followedFilePaths.has(filePath)) continue;
        stopWatching();
        stopWatchingByFilePath.delete(filePath);
      }
      for (const filePath of filePaths) {
        if (stopWatchingByFilePath.has(filePath)) continue;
        stopWatchingByFilePath.set(filePath, watchPath(filePath, () => refreshTimer.schedule(), {
          debounceMs: 0,
          onArmed: () => refreshTimer.schedule(),
          onUnwatchable: (target, reason) => logger.warn(`[display] cannot follow ${target}: ${reason}`),
        }));
      }
    }

    return {
      watchFiles,
      refreshSoon: () => refreshTimer.schedule(),
      stop: () => {
        watchFiles([]);
        refreshTimer.cancel();
        retryTimer.cancel();
      },
    };
  }

  function follow(sessionId: string, pages: readonly FollowedPage[]): void {
    if (isStopped) return;
    const followByElementId = followByElementIdBySessionId.get(sessionId) ?? new Map<string, PageFollow>();
    const followedElementIds = new Set(pages.map(({ elementId }) => elementId));
    for (const [elementId, pageFollow] of followByElementId) {
      if (followedElementIds.has(elementId)) continue;
      pageFollow.stop();
      followByElementId.delete(elementId);
    }
    for (const { elementId, filePaths } of pages) {
      const pageFollow = followByElementId.get(elementId) ?? startFollow(sessionId, elementId);
      followByElementId.set(elementId, pageFollow);
      pageFollow.watchFiles(filePaths);
    }
    if (followByElementId.size === 0) followByElementIdBySessionId.delete(sessionId);
    if (followByElementId.size > 0) followByElementIdBySessionId.set(sessionId, followByElementId);
  }

  function refreshSoon(sessionId: string): void {
    for (const pageFollow of followByElementIdBySessionId.get(sessionId)?.values() ?? []) pageFollow.refreshSoon();
  }

  function stop(): void {
    for (const sessionId of [...followByElementIdBySessionId.keys()]) follow(sessionId, []);
    isStopped = true;
  }

  return { follow, refreshSoon, stop };
}
