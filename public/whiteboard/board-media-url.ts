import { boardMediaDrawnFilename, boardMediaNamedPath, boardMediaOriginalFilename, WHITEBOARD_ASSET_ROUTE } from '#shared/contracts/whiteboard.ts';
import type { BoxMedia } from '#shared/contracts/whiteboard.ts';
import { serverUrl } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';

export function mediaOriginalUrlOf(media: Pick<BoxMedia, 'asset' | 'mime'>, server?: ServerKey): string {
  return serverUrl(`${WHITEBOARD_ASSET_ROUTE}/${boardMediaOriginalFilename(media)}`, server);
}

export function mediaDrawnUrlOf(media: Parameters<typeof boardMediaDrawnFilename>[0], server?: ServerKey): string | null {
  const drawnFilename = boardMediaDrawnFilename(media);
  return drawnFilename ? serverUrl(`${WHITEBOARD_ASSET_ROUTE}/${drawnFilename}`, server) : null;
}

export function mediaNamedUrlOf(media: BoxMedia, boxTitle: string): string {
  return serverUrl(boardMediaNamedPath(media, boxTitle));
}
