import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { TapeRow } from './TapeRow.tsx';
import type { TapeLine } from './usage-view-core.ts';

export function ReceiptTape(props: { lines: readonly TapeLine[]; total: string }): JSX.Element {
  return (
    <div class="usage-tape">
      <div class="usage-tape-roll">
        <For each={props.lines} keyed={(line) => line.key}>
          {(line) => (
            <div class="usage-tape-entry">
              <TapeRow name={line().name} cost={line().cost} share={line().share} />
              <div class="usage-tape-detail">{line().detail}</div>
            </div>
          )}
        </For>
      </div>
      <TapeRow name="Total" cost={props.total} share="*T" isTotal />
    </div>
  );
}
