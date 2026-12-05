import { Board } from './contracts/whiteboard.ts';
import { isLoopbackHostname } from './loopback-hosts.ts';
import { dashboardHashOfUrl } from './pack-approval.ts';

const BOARD_LINK_HASH_PREFIX = '#board/';

export function boardLinkUrl(port: number, boardId: string): string {
  return `http://localhost:${port}/${BOARD_LINK_HASH_PREFIX}${encodeURIComponent(boardId)}`;
}

function boardLinkHashOf(url: string, dashboardHost: string): string | null {
  const hash = dashboardHashOfUrl(url, dashboardHost);
  if (hash !== null) return hash;
  const parsed = URL.parse(url);
  const isLoopbackRoot = parsed !== null && parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname) && parsed.pathname === '/';
  return isLoopbackRoot ? parsed.hash : null;
}

export function boardIdOfLinkUrl(url: string, dashboardHost: string): string | null {
  const hash = boardLinkHashOf(url, dashboardHost);
  if (hash === null || !hash.startsWith(BOARD_LINK_HASH_PREFIX)) return null;
  const parsedId = Board.shape.id.safeParse(decodedOrNull(hash.slice(BOARD_LINK_HASH_PREFIX.length)));
  return parsedId.success ? parsedId.data : null;
}

function decodedOrNull(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}
