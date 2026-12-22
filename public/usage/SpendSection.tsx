import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Meter } from '../ui/Meter.tsx';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import { Segmented } from '../ui/Segmented.tsx';
import { ChartStrip } from './ChartStrip.tsx';
import { Counter } from './Counter.tsx';
import { ReceiptTape } from './ReceiptTape.tsx';
import type { BreakdownTab, SpendView, UsageRangeKey } from './usage-view-core.ts';
import { EmptyState } from '../ui/EmptyState.tsx';

type SpendSectionProps = {
  spend: SpendView;
  onSelectRange: (rangeKey: UsageRangeKey) => void;
  onSelectBreakdown: (tab: BreakdownTab) => void;
};

export function SpendSection(props: SpendSectionProps): JSX.Element {
  return (
    <section class="usage-section">
      <SectionHeading level={2} title="Spend" hint="list price estimate, not a bill" />
      <div class="usage-spend-head">
        <div class="usage-spend-summary">
          <Segmented label="Spend range" options={props.spend.rangeOptions} value={props.spend.rangeKey} size="small" onChange={(rangeKey) => props.onSelectRange(rangeKey)} />
          <Counter cells={props.spend.totalCells} size="large" label={`Spend ${props.spend.totalText}`} />
          <p class="usage-spend-delta">{props.spend.deltaText}</p>
        </div>
        <div class="usage-spend-trace">
          <Show when={props.spend.rangeKey} keyed>
            <ChartStrip geometry={props.spend.trace} size="full" label={props.spend.traceLabel} />
          </Show>
        </div>
      </div>
      <Show when={props.spend.budgets.length > 0}>
        <div class="usage-budgets">
          <For each={props.spend.budgets} keyed={(budget) => budget.key}>
            {(budget) => (
              <div class="usage-budget-item">
                <span class="usage-budget-label">{budget().text}</span>
                <Meter value={budget().value} label={budget().meterLabel} tone={budget().tone} />
              </div>
            )}
          </For>
        </div>
      </Show>
      <div class="usage-breakdown">
        <Segmented label="Spend breakdown" options={props.spend.tabOptions} value={props.spend.activeTab} size="small" onChange={(tab) => props.onSelectBreakdown(tab)} />
        <Show when={props.spend.tapeLines.length > 0} fallback={<EmptyState text="No spend recorded in this range." />}>
          <Show when={`${props.spend.rangeKey} ${props.spend.activeTab}`} keyed>
            <ReceiptTape lines={props.spend.tapeLines} total={props.spend.tapeTotal} />
          </Show>
        </Show>
      </div>
      <Show when={props.spend.missingPriceNote}>{(note) => <p class="usage-note">{note()}</p>}</Show>
    </section>
  );
}
