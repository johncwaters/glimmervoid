import type { JSX } from '@solidjs/web';
import { For, Show, createMemo } from 'solid-js';
import type { DisplayElement } from '#shared/contracts/session-displays.ts';
import { Disclosure } from '../ui/Disclosure.tsx';
import { Meter } from '../ui/Meter.tsx';
import { LINE_CHART_HEIGHT, LINE_CHART_WIDTH, chartFractionDigits, chartValueText, fullChartValueText, linePlotOf, shareOfLargest } from './display-pane-core.ts';

function ChartValues(props: { items: readonly { label: string; value: number }[]; fractionDigits?: number }): JSX.Element {
  return (
    <Show when={props.items.some((item) => chartValueText(item.value, props.fractionDigits) !== fullChartValueText(item.value))}>
      <Disclosure class="display-detail" summary="Full values" body={() => (
        <dl class="display-chart-values">
          <For each={props.items}>{(item) => <><dt>{item.label}</dt><dd>{fullChartValueText(item.value)}</dd></>}</For>
        </dl>
      )} />
    </Show>
  );
}

export function BarChartView(props: { element: Extract<DisplayElement, { type: 'bar-chart' }> }): JSX.Element {
  const largestValue = () => Math.max(...props.element.bars.map((bar) => bar.value));
  return (
    <figure class="display-code display-chart">
      <figcaption class="display-code-head display-chart-title">{props.element.title}</figcaption>
      <div class="display-code-well display-bars">
        <For each={props.element.bars}>
          {(bar) => (
            <div class="display-bar">
              <span class="display-bar-label">{bar.label}</span>
              <Meter value={shareOfLargest(bar.value, largestValue())} thickness="thick" />
              <span class="display-bar-value">{chartValueText(bar.value)}</span>
            </div>
          )}
        </For>
      </div>
      <ChartValues items={props.element.bars} />
    </figure>
  );
}

export function LineChartView(props: { element: Extract<DisplayElement, { type: 'line-chart' }> }): JSX.Element {
  const plot = createMemo(() => linePlotOf(props.element.points.map((point) => point.value)));
  const fractionDigits = () => chartFractionDigits(plot().highest - plot().lowest);
  const endpoints = () => [props.element.points[0], props.element.points.at(-1)];
  return (
    <figure class="display-code display-chart">
      <figcaption class="display-code-head display-chart-title">{props.element.title}</figcaption>
      <div class="display-code-well display-line">
        <div class="display-line-scale" aria-hidden="true">
          <span>{chartValueText(plot().highest, fractionDigits())}</span>
          <Show when={plot().lowest !== plot().highest}><span>{chartValueText(plot().lowest, fractionDigits())}</span></Show>
        </div>
        <svg class="display-line-plot" viewBox={`0 0 ${LINE_CHART_WIDTH} ${LINE_CHART_HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={props.element.points.map((point) => `${point.label} ${fullChartValueText(point.value)}`).join(', ')}>
          <Show when={plot().zero !== undefined}>
            <line class="display-line-zero" x2={LINE_CHART_WIDTH} y1={plot().zero} y2={plot().zero} vector-effect="non-scaling-stroke" />
          </Show>
          <polyline class="display-line-stroke" points={plot().points} vector-effect="non-scaling-stroke" />
        </svg>
        <div class="display-line-axis">
          <For each={endpoints()}>{(point) => <span>{point?.label} <strong>{chartValueText(point?.value ?? 0, fractionDigits())}</strong></span>}</For>
        </div>
      </div>
      <ChartValues items={props.element.points} fractionDigits={fractionDigits()} />
    </figure>
  );
}
