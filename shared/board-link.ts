import { Board, ElementId } from './contracts/whiteboard.ts';
import { isLoopbackHostname } from './loopback-hosts.ts';

const BOARD_LINK_HASH_PREFIX = '#board/';
const BOARD_LINK_BOXES_MAX = 8;
const DISPLAY_LINK_HASH_PREFIX = '#display/';

export interface BoardLinkTarget {
  boardId: string;
  boxIds: string[];
}

export function boardLinkUrl(origin: string, boardId: string, boxIds: readonly string[]): string {
  const cardList = boxIds.slice(0, BOARD_LINK_BOXES_MAX).join(',');
  const target = cardList ? `${encodeURIComponent(boardId)}/${cardList}` : encodeURIComponent(boardId);
  return `${origin}/${BOARD_LINK_HASH_PREFIX}${target}`;
}

export function displayLinkUrl(origin: string, sessionId: string): string {
  return `${origin}/${DISPLAY_LINK_HASH_PREFIX}${encodeURIComponent(sessionId)}`;
}

function isDashboardRootUrl(parsed: URL): boolean {
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.pathname === '/';
}

function boxIdsOfCardList(cardList: string): string[] {
  return cardList.split(',').filter((boxId) => ElementId.safeParse(boxId).success).slice(0, BOARD_LINK_BOXES_MAX);
}

export function boardLinkTargetOfUrl(url: string, dashboardHost: string, isListedBoard: (boardId: string) => boolean): BoardLinkTarget | null {
  const parsed = URL.parse(url);
  if (parsed === null || !isDashboardRootUrl(parsed) || !parsed.hash.startsWith(BOARD_LINK_HASH_PREFIX)) return null;
  const target = parsed.hash.slice(BOARD_LINK_HASH_PREFIX.length);
  const cardListStart = target.indexOf('/');
  const encodedBoardId = cardListStart === -1 ? target : target.slice(0, cardListStart);
  const parsedId = Board.shape.id.safeParse(decodedOrNull(encodedBoardId));
  if (!parsedId.success) return null;
  const isThisDashboard = parsed.host === dashboardHost || isLoopbackHostname(parsed.hostname) || isListedBoard(parsedId.data);
  if (!isThisDashboard) return null;
  const boxIds = cardListStart === -1 ? [] : boxIdsOfCardList(target.slice(cardListStart + 1));
  return { boardId: parsedId.data, boxIds };
}

export function displayLinkSessionIdOfUrl(url: string, dashboardHost: string, isListedSession: (sessionId: string) => boolean): string | null {
  const parsed = URL.parse(url);
  if (parsed === null || !isDashboardRootUrl(parsed) || !parsed.hash.startsWith(DISPLAY_LINK_HASH_PREFIX)) return null;
  const sessionId = decodedOrNull(parsed.hash.slice(DISPLAY_LINK_HASH_PREFIX.length));
  if (!sessionId) return null;
  const isThisDashboard = parsed.host === dashboardHost || isLoopbackHostname(parsed.hostname) || isListedSession(sessionId);
  return isThisDashboard ? sessionId : null;
}

function decodedOrNull(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}
