import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { HOOKS_APPLY_NOTE, HOOKS_HINT, totalsChips } from '../hooks-view-core.ts';
import type { HooksReport } from '../hooks-view-core.ts';

export function HooksTotals(props: { report: HooksReport | null }): JSX.Element {
  return (
    <section class="hooks-section">
      <div class="hooks-section-head">
        <h2 class="hooks-section-title">Hooks</h2>
        <span class="hooks-section-hint">{HOOKS_HINT}</span>
      </div>
      <div class="hooks-stats">
        <For each={totalsChips(props.report)} keyed={false}>
          {(chip) => (
            <span class="hooks-stat" data-tone={chip().tone ?? undefined}>
              <span class="hooks-stat-value">{chip().value}</span>
              <span class="hooks-stat-label">{chip().label}</span>
            </span>
          )}
        </For>
      </div>
      <p class="hooks-meta">{HOOKS_APPLY_NOTE}</p>
    </section>
  );
}
