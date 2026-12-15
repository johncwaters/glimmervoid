import { For, Show, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { Keycap } from '../ui/Keycap.tsx';
import { queryTag } from '../dom-helpers.ts';
import { mountIsland } from '../ui/island.ts';
import type { GestureBarView } from './gesture-bar-core.ts';

function GestureBar(props: { view: GestureBarView | null; onDownload: () => void }): JSX.Element {
  return (
    <Show when={props.view}>
      {(view) => (
        <div class="gesture-bar" role="status" data-trouble={view().isTrouble ? '' : undefined}>
          <Show when={view().asked}><div class="gesture-bar-asked">{view().asked}</div></Show>
          <Show when={view().transcript}><div class="gesture-bar-transcript"><span>{view().transcript}</span></div></Show>
          <div class="gesture-bar-row">
            <Show when={view().light?.pose} keyed>
              {(pose) => <span ref={(element) => element.style.setProperty('--fill-duration', `${untrack(() => view().light?.fillMs ?? 0)}ms`)} class="gesture-bar-light" data-pose={pose} aria-hidden="true" />}
            </Show>
            <span class="gesture-bar-status">{view().status}</span>
            <Show when={view().download}>
              {(download) => <Button variant="primary" size="small" label="Download" class="gesture-bar-download" disabled={download() === 'running'} onClick={() => props.onDownload()} />}
            </Show>
            <For each={view().hints} keyed={false}>
              {(hint) => (
                <span class="gesture-bar-hint">
                  <Keycap text={hint().pose} tone={hint().isHeld ? 'accent' : undefined} />
                  <span>{hint().action}</span>
                </span>
              )}
            </For>
          </div>
        </div>
      )}
    </Show>
  );
}

export function mountGestureBar(readView: () => GestureBarView | null, onDownload: () => void): void {
  const host = document.createElement('div');
  host.className = 'gesture-bar-dock';
  queryTag(document, '#rail-gestures', 'div').append(host);
  mountIsland(host, () => <GestureBar view={readView()} onDownload={onDownload} />);
}
