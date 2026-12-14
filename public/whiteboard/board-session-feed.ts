import { BOARD_PAGE_FEED_MESSAGE } from '#shared/contracts/whiteboard.ts';
import type { BoardPageFeed } from '#shared/contracts/whiteboard.ts';

let latestSessionFeed: BoardPageFeed = { type: BOARD_PAGE_FEED_MESSAGE, topic: 'sessions', sessions: [] };
let sessionFeedReader: (() => BoardPageFeed['sessions']) | null = null;
const feedListeners = new Set<(feed: BoardPageFeed) => void>();

export function setBoardSessionFeedReader(readSessions: () => BoardPageFeed['sessions']): void {
  sessionFeedReader = readSessions;
}

export function notifyBoardSessionFeedChanged(): void {
  if (feedListeners.size === 0 || !sessionFeedReader) return;
  const sessions = sessionFeedReader();
  if (JSON.stringify(sessions) === JSON.stringify(latestSessionFeed.sessions)) return;
  latestSessionFeed = { ...latestSessionFeed, sessions };
  for (const listener of feedListeners) listener(latestSessionFeed);
}

export function followBoardSessionFeed(listener: (feed: BoardPageFeed) => void): void {
  feedListeners.add(listener);
  if (sessionFeedReader) {
    latestSessionFeed = { ...latestSessionFeed, sessions: sessionFeedReader() };
  }
  listener(latestSessionFeed);
}
