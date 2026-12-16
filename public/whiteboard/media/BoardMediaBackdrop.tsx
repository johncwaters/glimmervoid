import { Match, Switch, flush } from 'solid-js';
import type { BoardBackdrop } from '#shared/contracts/whiteboard-tiles.ts';
import { mountIsland } from '../../ui/island.ts';
import { createSyncedSignal } from '../../ui/store-signal.ts';
import { mediaOriginalUrlOf } from '../board-media-layer-core.ts';

export function createBoardBackdropHost() {
  const state = createSyncedSignal<{ backdrop: BoardBackdrop | null; frame: HTMLIFrameElement | null }>({ backdrop: null, frame: null });
  const backdropElement = (<div class="wb-backdrop" />) as HTMLDivElement;

  mountIsland(
    backdropElement,
    () => {
      const shown = () => state.read().backdrop;
      const frame = () => state.read().frame;
      return (
        <Switch>
          <Match when={shown()?.kind === 'video' ? shown() : null}>
            {(videoBackdrop) => (
              <video
                ref={(video) => {
                  video.muted = true;
                  video.defaultMuted = true;
                  video.style.objectFit = 'cover';
                }}
                class="wb-media-video"
                muted
                loop
                playsinline
                autoplay
                src={mediaOriginalUrlOf(videoBackdrop())}
              />
            )}
          </Match>
          <Match when={shown()?.kind === 'page' ? frame() : null}>
            {(pageFrame) => <>{pageFrame()}</>}
          </Match>
          <Match when={shown()?.kind === 'image' ? shown() : null}>
            {(imageBackdrop) => (
              <img
                class="wb-backdrop-image"
                alt=""
                src={mediaOriginalUrlOf(imageBackdrop())}
              />
            )}
          </Match>
        </Switch>
      );
    },
    { lifecycleHost: document.body },
  );

  function show(backdrop: BoardBackdrop | null, frame: HTMLIFrameElement | null): void {
    backdropElement.classList.toggle('is-shown', backdrop !== null);
    state.update({ backdrop, frame });
    flush();
  }

  return { element: backdropElement, show };
}
