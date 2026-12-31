import type { JSX } from '@solidjs/web';
import { For, Show, createEffect, createMemo, createSignal } from 'solid-js';
import type { DisplayElement } from '#shared/contracts/session-displays.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { flowCaptionsOf, flowLayoutOf } from './display-pane-core.ts';

type FlowElement = Extract<DisplayElement, { type: 'flow' }>;

interface FlowMeasure {
  graphWidth: number;
  labelHeights: ReadonlyMap<string, number>;
}

function watchFlowSize(graph: SVGSVGElement, onMeasure: (measured: FlowMeasure) => void): () => void {
  const labels = graph.querySelectorAll<HTMLSpanElement>('.display-flow-node-label');
  const measure = (): void => onMeasure({
    graphWidth: graph.clientWidth,
    labelHeights: new Map(Array.from(labels, (label) => [label.dataset.nodeId ?? '', label.offsetHeight])),
  });
  let frame = requestAnimationFrame(measure);
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(measure);
  });
  observer.observe(graph);
  for (const label of labels) observer.observe(label);
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
  };
}

function FlowNodeView(props: { node: FlowElement['nodes'][number]; isOpen: boolean; onToggle: () => void }): JSX.Element {
  const tone = () => props.node.tone ?? 'neutral';
  return (
    <Show when={props.node.detail !== undefined} fallback={<span class="display-flow-node" data-tone={tone()}><span class="display-flow-node-label" data-node-id={props.node.id}>{props.node.label}</span></span>}>
      <Pressable class="display-flow-node" data-tone={tone()} data-has-detail="" aria-expanded={props.isOpen ? 'true' : 'false'} onClick={() => props.onToggle()}><span class="display-table-detail-marker" aria-hidden="true" /><span class="display-flow-node-label" data-node-id={props.node.id}>{props.node.label}</span></Pressable>
    </Show>
  );
}

export function FlowView(props: { elementId: string; element: FlowElement }): JSX.Element {
  const [openNodeId, setOpenNodeId] = createSignal<string | null>(null);
  const [measured, setMeasured] = createSignal<FlowMeasure>({ graphWidth: 320, labelHeights: new Map() });
  const layout = createMemo(() => flowLayoutOf(props.element, measured().graphWidth, measured().labelHeights));
  const captions = createMemo(() => flowCaptionsOf(layout().edges, measured().graphWidth));
  let graph!: SVGSVGElement;
  createEffect(
    () => props.element.nodes.map((node) => [node.id, node.detail !== undefined]),
    () => watchFlowSize(graph, setMeasured),
  );
  const arrowId = () => `display-flow-arrow-${props.elementId}`;
  const openNode = () => props.element.nodes.find((node) => node.id === openNodeId() && node.detail !== undefined);
  return (
    <figure class="display-flow">
      <Show when={layout().needsWideLayout}><span class="display-flow-hint">Scroll sideways to see all paths</span></Show>
      <div class="display-flow-scroll">
        <svg ref={(element) => { graph = element; }} class="display-flow-graph" data-wide={layout().needsWideLayout ? '' : undefined} aria-label={props.element.nodes.map((node) => node.label).join(', ')} width="100%" height={layout().height}>
          <defs>
            <marker id={arrowId()} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path class="display-flow-arrowhead" d="M0 0L10 5L0 10z" />
            </marker>
          </defs>
          <For each={layout().edges} keyed={false}>
            {(edge) => <path class="display-flow-edge" data-dashed={edge().isDashed ? '' : undefined} d={edge().path} marker-end={`url(#${arrowId()})`} />}
          </For>
          <For each={captions().inline} keyed={false}>
            {(edge) => <text class="display-flow-edge-label" x={edge().x} y={edge().y} text-anchor="middle" dominant-baseline="middle">{edge().label}</text>}
          </For>
          <For each={layout().nodes} keyed={(place) => place.node.id}>
            {(place) => (
              <foreignObject x={place().center - place().width / 2} y={place().top} width={place().width} height={place().height}>
                <FlowNodeView node={place().node} isOpen={openNodeId() === place().node.id} onToggle={() => setOpenNodeId(openNodeId() === place().node.id ? null : place().node.id)} />
              </foreignObject>
            )}
          </For>
        </svg>
      </div>
      <For each={captions().below} keyed={false}>
        {(edge) => <div class="display-flow-caption">{edge().from} &rarr; {edge().to} <strong>{edge().label}</strong></div>}
      </For>
      <figcaption class="display-flow-detail" hidden={openNode() === undefined}>
        <span class="display-flow-detail-label">{openNode()?.label ?? ''}</span>
        <span class="display-flow-detail-text">{openNode()?.detail ?? ''}</span>
      </figcaption>
    </figure>
  );
}
