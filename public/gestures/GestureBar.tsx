import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Keycap } from '../ui/Keycap.tsx';
import { mountIsland } from '../ui/island.ts';
import type { GestureBarView } from './gesture-bar-core.ts';

function GestureBar(props: { view: GestureBarView | null }): JSX.Element {
  return (
    <Show when={props.view}>
      {(view) => (
        <div class="gesture-bar" role="status" data-trouble={view().isTrouble ? '' : undefined}>
          <Show when={view().transcript}><div class="gesture-bar-transcript"><span>{view().transcript}</span></div></Show>
          <div class="gesture-bar-row">
            <span class="gesture-bar-status">{view().status}</span>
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

export function mountGestureBar(readView: () => GestureBarView | null): void {
  const host = document.createElement('div');
  host.className = 'gesture-bar-host';
  document.body.append(host);
  mountIsland(host, () => <GestureBar view={readView()} />);
}
