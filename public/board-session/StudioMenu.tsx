import { For, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';

export type StudioMenuEntry = { kind: 'item'; label: string; action: string; onPick: () => void } | { kind: 'rule' };

export interface StudioMenuHandle {
  element: HTMLElement;
  open(entries: readonly StudioMenuEntry[]): void;
}

function StudioMenu(props: { entries: readonly StudioMenuEntry[] }): JSX.Element {
  return (
    <For each={props.entries}>
      {(entry) => entry.kind === 'rule'
        ? <div class="bs-menu-rule" />
        : (
          <Pressable class="bs-menu-item" role="menuitem" data-action={entry.action} onClick={() => entry.onPick()}>
            <span class="bs-menu-name">{entry.label}</span>
          </Pressable>
        )}
    </For>
  );
}

export function createStudioMenu(): StudioMenuHandle {
  const element = (<div class="bs-menu bs-card-menu bs-repo-menu" role="menu" hidden />) as HTMLElement;
  const entries = createSyncedSignal<readonly StudioMenuEntry[]>([]);
  mountIsland(element, () => <StudioMenu entries={entries.read()} />, { lifecycleHost: document.documentElement });
  return {
    element,
    open: (nextEntries) => {
      entries.update(nextEntries);
      flush();
    },
  };
}
