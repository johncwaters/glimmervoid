import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ChartStrip } from './ChartStrip.tsx';
import { Counter } from './Counter.tsx';
import { reportedText } from './usage-view-core.ts';
import type { LimitCardModel } from './usage-view-core.ts';

export function LimitCard(props: { card: LimitCardModel; nowMs: number }): JSX.Element {
  return (
    <article class="usage-limit-card" data-tone={props.card.tone === 'ok' ? undefined : props.card.tone}>
      <div class="usage-limit-head">
        <span class="usage-limit-agent">{props.card.vendorLabel}</span>
        <Show when={props.card.accountId}>{(accountId) => <span class="usage-limit-account">{accountId()}</span>}</Show>
      </div>
      <For each={props.card.windows} keyed={(window) => window.key}>
        {(window) => (
          <div class="usage-limit-window">
            <div class="usage-limit-window-head">
              <span class="usage-limit-window-label">{window().label}</span>
              <Counter cells={window().counterCells} size="small" isWarning={window().isOverPace} label={`${window().label} ${window().usedText} used`} />
            </div>
            <ChartStrip geometry={window().strip} size="full" label={window().lineText} />
            <p class="usage-limit-projection">{window().lineText}</p>
          </div>
        )}
      </For>
      <Show when={props.card.reportedAtMs}>
        {(reportedAtMs) => (
          <p class="usage-limit-source" data-stale={props.card.isStale ? 'true' : undefined}>
            {reportedText(reportedAtMs(), props.card.isStale, props.nowMs)}
          </p>
        )}
      </Show>
    </article>
  );
}
