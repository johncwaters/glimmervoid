import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { CounterCell } from './counter-core.ts';

type CounterProps = {
  cells: readonly CounterCell[];
  size: 'small' | 'large';
  isWarning?: boolean;
  label: string;
};

const WHEEL_DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

export function Counter(props: CounterProps): JSX.Element {
  return (
    <span class="usage-counter" data-scale={props.size} data-tone={props.isWarning ? 'warn' : undefined} role="img" aria-label={props.label}>
      <For each={props.cells} keyed={(cell) => cell.key}>
        {(cell) => (
          <Show when={cell().isDigit} fallback={<span class="usage-counter-sep" aria-hidden="true">{cell().char}</span>}>
            <span class="usage-counter-cell" data-accent={cell().isAccent ? '' : undefined} aria-hidden="true">
              <span class="usage-counter-wheel" data-digit={cell().char}>
                <For each={WHEEL_DIGITS}>{(digit) => <span>{digit}</span>}</For>
              </span>
            </span>
          </Show>
        )}
      </For>
    </span>
  );
}
