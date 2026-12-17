import { Match, Show, Switch, flush } from 'solid-js';
import type { BoxMedia, LinkStateOfBox } from '#shared/contracts/whiteboard.ts';
import { mountIsland } from '../../ui/island.ts';
import { createSyncedSignal } from '../../ui/store-signal.ts';
import { mediaOriginalUrlOf } from '../board-media-layer-core.ts';
import type { SheetHeadData } from '../board-media-layer-core.ts';
import { BoardMediaDocCard, prepareBoardDoc } from './BoardMediaDocCard.tsx';
import type { PreparedBoardDoc } from './BoardMediaDocCard.tsx';
import { BoardMediaSheetCard } from './BoardMediaSheetCard.tsx';

export type BoardMediaCardContent =
  | { kind: 'video'; media: Pick<BoxMedia, 'asset' | 'mime'>; fit: 'fill' | 'fit' }
  | { kind: 'doc'; mime: string; loadDoc: () => Promise<string | null> }
  | { kind: 'sheet'; mime: string; loadSheet: () => Promise<SheetHeadData | null> }
  | { kind: 'page'; frame: HTMLIFrameElement };

interface MountedBoardMediaCard {
  node: HTMLDivElement;
  setLinkState: (linkState: LinkStateOfBox | undefined) => void;
  dispose: () => void;
}

export function createBoardMediaLayerHost(): HTMLDivElement {
  return (<div class="wb-media-layer" />) as HTMLDivElement;
}

export function mountBoardMediaCard(
  boxId: string,
  content: BoardMediaCardContent,
): MountedBoardMediaCard {
  const mediaKind = content.kind;
  const node = (<div class="wb-media" data-box-id={boxId} data-media-kind={mediaKind} />) as HTMLDivElement;
  const linkState = createSyncedSignal<LinkStateOfBox | undefined>(undefined);
  let lastLinkState: LinkStateOfBox | undefined;
  const preparedDoc = createSyncedSignal<PreparedBoardDoc>({ kind: 'loading' });
  const sheetHead = createSyncedSignal<SheetHeadData | null | undefined>(undefined);
  let lifecycle: 'open' | 'disposed' = 'open';

  if (content.kind === 'doc') {
    const mime = content.mime;
    void content.loadDoc().then((loaded) => {
      if (lifecycle === 'open') preparedDoc.update(prepareBoardDoc(mime, loaded));
    });
  }
  if (content.kind === 'sheet') {
    void content.loadSheet().then((loaded) => {
      if (lifecycle === 'open') sheetHead.update(loaded);
    });
  }

  const disposeIsland = mountIsland(
    node,
    () => (
      <>
        <Switch>
          <Match when={content.kind === 'video' ? content : null}>
            {(videoContent) => (
              <video
                ref={(video) => {
                  video.muted = true;
                  video.defaultMuted = true;
                  video.style.objectFit = videoContent().fit === 'fit' ? 'contain' : 'cover';
                }}
                class="wb-media-video"
                muted
                loop
                playsinline
                autoplay
                src={mediaOriginalUrlOf(videoContent().media)}
              />
            )}
          </Match>
          <Match when={content.kind === 'doc' ? content : null}>
            {(docContent) => <BoardMediaDocCard mime={docContent().mime} prepared={preparedDoc.read()} />}
          </Match>
          <Match when={content.kind === 'sheet' ? content : null}>
            {(sheetContent) => <BoardMediaSheetCard mime={sheetContent().mime} head={sheetHead.read()} />}
          </Match>
          <Match when={content.kind === 'page' ? content : null}>
            {(pageContent) => <>{pageContent().frame}</>}
          </Match>
        </Switch>
        <Show when={linkState.read()}>
          {(currentLink) => (
            <span class="wb-media-link-chip" data-link-state={currentLink().state}>
              {currentLink().text}
            </span>
          )}
        </Show>
      </>
    ),
    { lifecycleHost: document.body },
  );

  return {
    node,
    setLinkState: (next) => {
      if (lastLinkState?.state === next?.state && lastLinkState?.text === next?.text) return;
      lastLinkState = next;
      linkState.update(next);
      flush();
    },
    dispose: () => {
      lifecycle = 'disposed';
      disposeIsland();
    },
  };
}
