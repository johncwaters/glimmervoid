import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { mountIsland } from '../ui/island.ts';
import type { RemoteNotice } from './machine-frame-core.ts';

export interface RemoteLayer {
  layer: HTMLElement;
  frames: HTMLElement;
}

interface RemoteLayerEvents {
  onTryAgain: () => void;
  onPressPage: () => void;
  onEscape: () => void;
}

export function createRemoteLayer(readNotice: () => RemoteNotice | null, { onTryAgain, onPressPage, onEscape }: RemoteLayerEvents): RemoteLayer {
  const cancelOnEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') onEscape();
  };
  const layer = (<section class="remote-view" tabindex={-1} aria-label="Another machine" onKeyDown={cancelOnEscape} />) as HTMLElement;
  const frames = (<div class="remote-view-frames" />) as HTMLElement;
  mountIsland(layer, () => (
    <>
      <div class="remote-view-page" onPointerDown={onPressPage}>
        <Show when={readNotice()}>
          {(notice): JSX.Element => (
            <div class="remote-view-notice" role="status">
              <EmptyState
                variant="centered"
                title={notice().title}
                text={notice().text}
                actions={notice().canTryAgain ? <Button variant="secondary" label="Try again" action="reopen-machine" onClick={onTryAgain} /> : undefined}
              />
            </div>
          )}
        </Show>
      </div>
      {frames}
      <div class="remote-view-scrim" />
    </>
  ), { lifecycleHost: document.documentElement });
  return { layer, frames };
}
