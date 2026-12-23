import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { mountIsland } from '../ui/island.ts';
import type { RemoteNotice } from './machine-frame-core.ts';

export function createRemoteFrameArea(readNotice: () => RemoteNotice | null, { onTryAgain, onPress }: { onTryAgain: () => void; onPress: () => void }): { area: HTMLElement; frames: HTMLElement } {
  const area = (<section class="remote-view" aria-label="Another machine" onPointerDown={onPress} />) as HTMLElement;
  const frames = (<div class="remote-view-frames" />) as HTMLElement;
  mountIsland(area, () => (
    <>
      {frames}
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
    </>
  ), { lifecycleHost: document.documentElement });
  return { area, frames };
}
