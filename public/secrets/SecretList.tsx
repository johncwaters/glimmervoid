import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Pressable } from '../ui/Pressable.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { KeyGlyph } from './KeyGlyph.tsx';
import { accessSummaryOf } from './vault-secrets-core.ts';
import type { SecretEntry } from './vault-secrets-core.ts';
import { EmptyState } from '../ui/EmptyState.tsx';

export function SecretList(props: { entries: SecretEntry[]; pickedName: string | null; onPick: (name: string) => void; onFilter: (text: string) => void }): JSX.Element {
  return (
    <div class="vault-list">
      <TextInput type="search" size="small" placeholder="Filter secrets" label="Filter secrets" onInput={(text) => props.onFilter(text)} />
      <div class="vault-list-rows">
        <For each={props.entries} keyed={(entry) => entry.name}>
          {(entry) => (
            <Pressable class="vault-list-row" aria-current={entry().name === props.pickedName ? 'true' : undefined} onClick={() => props.onPick(entry().name)}>
              <KeyGlyph size={14} />
              <span class="vault-list-text">
                <span class="vault-list-name">{entry().name}</span>
                <span class="vault-meta">{accessSummaryOf(entry())}</span>
              </span>
            </Pressable>
          )}
        </For>
        <Show when={props.entries.length === 0}>
          <div class="vault-list-none"><EmptyState text="No secret matches." /></div>
        </Show>
      </div>
    </div>
  );
}
