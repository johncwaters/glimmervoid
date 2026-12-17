import { For, Show, createMemo, createRoot, flush } from 'solid-js';
import { insert } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import { Keycap } from './ui/Keycap.tsx';
import { mountIsland } from './ui/island.ts';
import { keyChordParts } from './ui/keycap-core.ts';

function ShortcutChordParts(props: { keys: readonly string[] }): JSX.Element {
  const parts = createMemo(() => keyChordParts(props.keys));
  return (
    <For each={parts()}>
      {(part) => (
        <Show
          when={part.kind === 'key'}
          fallback={<span class={part.className}>{part.text}</span>}
        >
          <Keycap text={part.text} />
        </Show>
      )}
    </For>
  );
}

export function createShortcutKeysElement(chord: readonly string[]): HTMLElement {
  const host = document.createElement('span');
  host.className = 'ui-key-chord shortcut-keys';
  let disposeRoot: (() => void) | undefined;
  createRoot((dispose) => {
    disposeRoot = dispose;
    insert(host, () => <ShortcutChordParts keys={chord} />);
  });
  flush();
  disposeRoot?.();
  return host;
}

export function createNextAttentionKeysElement(chord: () => readonly string[]): HTMLElement {
  const host = document.createElement('span');
  host.className = 'ui-key-chord shortcut-keys next-attention-keys';
  mountIsland(host, () => <ShortcutChordParts keys={chord()} />);
  return host;
}
