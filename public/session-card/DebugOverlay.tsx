import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CLOSE_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { debugSectionsOf } from './debug-overlay-core.ts';
import type { DebugSection, DebugStatePayload } from './debug-overlay-core.ts';

export interface DebugOverlayHandle {
  show: (payload: DebugStatePayload) => void;
  close: () => void;
}

function DebugOverlay(props: { sections: DebugSection[] | null; onClose: () => void }): JSX.Element {
  return (
    <>
      <div class="debug-close">
        <Button variant="icon" size="small" label="Close debug overlay" icon={createLineIcon(CLOSE_ICON_PATH)} onClick={() => props.onClose()} />
      </div>
      <Show when={props.sections === null}>
        <EmptyState text="Loading debug details." />
      </Show>
      <For each={props.sections ?? []} keyed={false}>
        {(section) => (
          <div class="debug-section">
            <div class="debug-section-title">{section().title}</div>
            <For each={section().fields} keyed={false}>
              {(field) => (
                <div class={field().className}>
                  <For each={field().parts} keyed={false}>
                    {(part) => <span class={part().className ?? undefined}>{part().text}</span>}
                  </For>
                </div>
              )}
            </For>
          </div>
        )}
      </For>
    </>
  );
}

export function mountDebugOverlay(card: HTMLElement, onClose: () => void): DebugOverlayHandle {
  const sections = createSyncedSignal<DebugSection[] | null>(null);
  const host = document.createElement('div');
  host.className = 'debug-overlay';
  card.appendChild(host);
  const disposeIsland = mountIsland(host, () => <DebugOverlay sections={sections.read()} onClose={onClose} />, { lifecycleHost: document.body });
  return {
    show: (payload) => { sections.update(debugSectionsOf(payload)); },
    close: () => {
      disposeIsland();
      host.remove();
    },
  };
}
