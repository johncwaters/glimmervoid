import { For, Show, createUniqueId, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { stripTextScaleOf } from './strip-geometry-core.ts';
import type { ChartStripGeometry } from './strip-geometry-core.ts';

type ChartStripProps = {
  geometry: ChartStripGeometry;
  size: 'full' | 'compact';
  label: string;
};

export function ChartStrip(props: ChartStripProps): JSX.Element {
  let stripElement: SVGSVGElement | undefined;
  onSettled(() => {
    const widthObserver = new ResizeObserver(([entry]) => {
      stripElement?.style.setProperty('--usage-strip-text-scale', String(stripTextScaleOf(props.geometry.width, entry.contentRect.width)));
    });
    if (stripElement) widthObserver.observe(stripElement);
    return () => widthObserver.disconnect();
  });
  const revealId = createUniqueId();
  const inkEndX = () => props.geometry.carriage?.x1 ?? props.geometry.paper.x + props.geometry.paper.width;
  return (
    <svg
      ref={(element) => { stripElement = element; }}
      class="usage-strip"
      data-scale={props.size}
      viewBox={`0 0 ${props.geometry.width} ${props.geometry.height}`}
      width={props.geometry.width}
      height={props.geometry.height}
      role="img"
      aria-label={props.label}
    >
      <rect class="usage-strip-paper" x={props.geometry.paper.x} y={props.geometry.paper.y} width={props.geometry.paper.width} height={props.geometry.paper.height} />
      <For each={props.geometry.holes}>{(hole) => <circle class="usage-strip-hole" cx={hole.cx} cy={hole.cy} r="2" />}</For>
      <For each={props.geometry.minorLines}>{(line) => <line class="usage-strip-grid" x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} />}</For>
      <For each={props.geometry.majorLines}>{(line) => <line class="usage-strip-grid-major" x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2} />}</For>
      <Show when={props.geometry.limitLine}>
        {(line) => <line class="usage-strip-limit" x1={line().x1} y1={line().y1} x2={line().x2} y2={line().y2} />}
      </Show>
      <For each={props.geometry.axisLabels}>
        {(label) => <text class="usage-strip-axis" x={label.x} y={label.y} text-anchor={label.anchor}>{label.text}</text>}
      </For>
      <For each={props.geometry.dayLabels}>
        {(label) => <text class="usage-strip-day" x={label.x} y={label.y} text-anchor={label.anchor}>{label.text}</text>}
      </For>
      <Show when={props.geometry.outLine}>
        {(line) => <line class="usage-strip-out" x1={line().x1} y1={line().y1} x2={line().x2} y2={line().y2} />}
      </Show>
      <Show when={props.geometry.pacePath}>{(pacePath) => <path class="usage-strip-pace" d={pacePath()} />}</Show>
      <clipPath id={revealId}>
        <rect class="usage-strip-reveal" x={props.geometry.paper.x - 2} y="0" width={inkEndX() - props.geometry.paper.x + 4} height={props.geometry.height} />
      </clipPath>
      <Show when={props.geometry.inkPath}>{(inkPath) => <path class="usage-strip-ink" clip-path={`url(#${revealId})`} d={inkPath()} />}</Show>
      <Show when={props.geometry.carriage}>
        {(line) => <line class="usage-strip-carriage" x1={line().x1} y1={line().y1} x2={line().x2} y2={line().y2} />}
      </Show>
      <Show when={props.geometry.penPath}>{(penPath) => <path class="usage-strip-pen" d={penPath()} />}</Show>
      <Show when={props.geometry.outLabel}>
        {(label) => <text class="usage-strip-out-label" x={label().x} y={label().y} text-anchor={label().anchor}>{label().text}</text>}
      </Show>
      <For each={props.geometry.valueLabels}>
        {(label) => <text class="usage-strip-value" x={label.x} y={label.y} text-anchor={label.anchor}>{label.text}</text>}
      </For>
    </svg>
  );
}
