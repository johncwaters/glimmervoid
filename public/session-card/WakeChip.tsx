import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';

interface WakeChipOptions {
  readNextWakeText: () => string | null;
  openWakes: () => void;
}

function WakeChip(props: WakeChipOptions): JSX.Element {
  const open = (event: MouseEvent): void => {
    event.stopPropagation();
    props.openWakes();
  };
  return (
    <Show when={props.readNextWakeText()}>
      {(wakeText) => (
        <Pressable class="signal session-wake-chip" aria-label="Show the wakes set for this session" onClick={open}>
          <span class="signal-text">wake {wakeText()}</span>
        </Pressable>
      )}
    </Show>
  );
}

export function mountWakeChip(slot: HTMLElement, options: WakeChipOptions): () => void {
  return mountIsland(slot, () => <WakeChip {...options} />, { lifecycleHost: document.body });
}
