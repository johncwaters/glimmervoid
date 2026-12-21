import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { CounterCell } from './usage-view-core.ts';

type CounterProps = {
  cells: readonly CounterCell[];
  size: 'small' | 'large';
  isWarning?: boolean;
  label: string;
};

export function Counter(props: CounterProps): JSX.Element {
  return (
    <span class="usage-counter" data-scale={props.size} data-tone={props.isWarning ? 'warn' : undefined} role="img" aria-label={props.label}>
      <For each={props.cells}>
        {(cell) => (
          <Show when={cell.isDigit} fallback={<span class="usage-counter-sep" aria-hidden="true">{cell.char}</span>}>
            <span class="usage-counter-cell" data-accent={cell.isAccent ? '' : undefined} aria-hidden="true">
              <Show when={cell.rollToChar} fallback={cell.char}>
                {(rollToChar) => (
                  <span class="usage-counter-roll">
                    <span>{cell.char}</span>
                    <span>{rollToChar()}</span>
                  </span>
                )}
              </Show>
            </span>
          </Show>
        )}
      </For>
    </span>
  );
}
