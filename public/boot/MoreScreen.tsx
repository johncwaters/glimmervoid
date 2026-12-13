import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createLineIcon } from '../svg-dom.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { viewAttentionState } from '../view-registry-core.ts';
import type { ViewEntry } from './view-keys-core.ts';

interface MoreScreenProps {
  rows: readonly ViewEntry[];
  dropTargetView: string | null;
  onOpen: (view: string) => void;
  onDragStart: (view: string, event: DragEvent) => void;
  onDragOver: (view: string, event: DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (view: string, event: DragEvent) => void;
  onDragEnd: () => void;
}

export function MoreScreen(props: MoreScreenProps): JSX.Element {
  return (
    <nav class="more-rows" aria-label="More views">
      <For each={props.rows} keyed={(row) => row.view}>
        {(row) => (
          <Pressable
            id={`more-row-${row().view}`}
            class="more-row"
            draggable="true"
            data-drop-target={row().view === props.dropTargetView ? 'true' : undefined}
            onClick={() => props.onOpen(row().view)}
            onDragStart={(event) => props.onDragStart(row().view, event)}
            onDragOver={(event) => props.onDragOver(row().view, event)}
            onDragLeave={() => props.onDragLeave()}
            onDrop={(event) => props.onDrop(row().view, event)}
            onDragEnd={() => props.onDragEnd()}
          >
            {row().iconUrl === null ? createLineIcon(row().iconPath) : <img class="pack-tab-icon" src={row().iconUrl ?? ''} alt="" decoding="async" referrerpolicy="no-referrer" />}
            {row().label}
            <Show when={viewAttentionState(row().attention).isActive}>
              <span class="more-row-lamp" data-attention={viewAttentionState(row().attention).level ?? undefined} aria-hidden="true" />
            </Show>
          </Pressable>
        )}
      </For>
    </nav>
  );
}
