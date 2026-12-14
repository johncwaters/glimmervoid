import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { TapeLine } from './usage-view-core.ts';

export function ReceiptTape(props: { lines: readonly TapeLine[]; total: string }): JSX.Element {
  return (
    <div class="usage-tape">
      <div class="usage-tape-roll">
        <For each={props.lines} keyed={(line) => line.key}>
          {(line) => (
            <div class="usage-tape-entry">
              <div class="usage-tape-line">
                <span class="usage-tape-name">{line().name}</span>
                <span class="usage-tape-leader" aria-hidden="true" />
                <span class="usage-tape-cost">{line().cost}</span>
                <span class="usage-tape-share">{line().share}</span>
              </div>
              <div class="usage-tape-detail">{line().detail}</div>
            </div>
          )}
        </For>
      </div>
      <div class="usage-tape-line usage-tape-total">
        <span class="usage-tape-name">Total</span>
        <span class="usage-tape-leader" aria-hidden="true" />
        <span class="usage-tape-cost">{props.total}</span>
        <span class="usage-tape-share">*T</span>
      </div>
    </div>
  );
}
