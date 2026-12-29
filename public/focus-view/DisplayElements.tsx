import type { JSX } from '@solidjs/web';
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import { isStructuredChoicesElement } from '#shared/contracts/session-displays.ts';
import type { DisplayElement, SessionDisplay } from '#shared/contracts/session-displays.ts';
import { parseUnifiedDiff } from '#shared/unified-diff.ts';
import { mountPatchDiff } from '../review/diff-view.ts';
import { HOME_SERVER } from '../server-url.ts';
import { CopyButton } from '../ui/CopyButton.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { Meter } from '../ui/Meter.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { QrCode } from '../ui/QrCode.tsx';
import { Tabs } from '../ui/Tabs.tsx';
import { Tag } from '../ui/Tag.tsx';
import { DisplayChoices } from './DisplayChoices.tsx';
import { DisplayComponentView } from './DisplayComponents.tsx';
import { useDisplayPicker } from './DisplayElementPickerBar.tsx';
import { useDisplayReply } from './DisplayReplyBar.tsx';
import { GalleryView, PictureView } from './DisplayPictures.tsx';
import { mountDisplayPage } from './display-page-frame.ts';
import type { FittedHeight } from './display-page-frame.ts';
import type { TreeBranch } from './display-pane-core.ts';
import { LINE_CHART_HEIGHT, LINE_CHART_WIDTH, PICTURE_MAX_HEIGHT, withBlankContextLines, codeRowsOf, flowLayoutOf, displayCellText, linePointsOf, meterToneOf, progressShare, progressText, shareOfLargest, tableCellPartsOf, tagToneOf, textRunsOf, treeBranchesOf } from './display-pane-core.ts';

type ElementOf<Type extends DisplayElement['type']> = Extract<DisplayElement, { type: Type }>;
type ElementsById = Readonly<Record<string, DisplayElement>>;

function ChildViews(props: { sessionId: string | null; elements: ElementsById; childIds: readonly string[] }): JSX.Element {
  return <For each={props.childIds}>{(childId) => <ElementView sessionId={props.sessionId} elements={props.elements} elementId={childId} />}</For>;
}

function TabsView(props: { sessionId: string | null; elements: ElementsById; elementId: string; element: ElementOf<'tabs'> }): JSX.Element {
  const [shownValue, setShownValue] = createSignal('0');
  const idPrefix = `display-tabs-${props.elementId}`;
  const items = () => props.element.labels.map((label, index) => ({ value: String(index), label, triggerId: `${idPrefix}-tab-${index}`, panelId: `${idPrefix}-panel-${index}` }));
  const shownIndex = () => Math.min(Number(shownValue()), props.element.children.length - 1);
  return (
    <div class="display-tabs">
      <Tabs
        listId={`${idPrefix}-list`}
        listClass="display-tab-list"
        listLabel={props.element.labels.join(', ')}
        items={items()}
        activeValue={shownValue()}
        onChange={setShownValue}
        onClickSelect={setShownValue}
        triggerClass="display-tab"
        renderTrigger={(item) => item().label}
      />
      <div class="display-tab-panel" role="tabpanel" id={`${idPrefix}-panel-${shownIndex()}`} aria-labelledby={`${idPrefix}-tab-${shownIndex()}`}>
        <ElementView sessionId={props.sessionId} elements={props.elements} elementId={props.element.children[shownIndex()] ?? ''} />
      </div>
    </div>
  );
}

function LinkedText(props: { text: string }): JSX.Element {
  return (
    <For each={textRunsOf(props.text)}>
      {(run) => (run.kind === 'link' ? <a class="display-link" href={run.href} target="_blank" rel="noopener noreferrer">{run.text}</a> : run.text)}
    </For>
  );
}

function TableView(props: { element: ElementOf<'table'> }): JSX.Element {
  return (
    <div class="display-table-scroll">
      <table class="display-table">
        <thead>
          <tr><For each={props.element.columns}>{(column) => <th>{column}</th>}</For></tr>
        </thead>
        <tbody>
          <For each={props.element.rows}>
            {(row) => (
              <tr>
                <For each={props.element.columns}>
                  {(_column, columnIndex) => {
                    const cell = () => tableCellPartsOf(row[columnIndex()]);
                    return (
                      <td data-numeric={typeof cell().value === 'number' ? '' : undefined} data-tone={cell().tone}>
                        <LinkedText text={displayCellText(cell().value)} />
                        <Show when={cell().bar !== undefined}><Meter value={(cell().bar ?? 0) / 100} tone={meterToneOf(cell().tone)} thickness="thin" /></Show>
                      </td>
                    );
                  }}
                </For>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}

function BarChartView(props: { element: ElementOf<'bar-chart'> }): JSX.Element {
  const largestValue = () => Math.max(...props.element.bars.map((bar) => bar.value));
  return (
    <figure class="display-chart">
      <p class="display-chart-title">{props.element.title}</p>
      <div class="display-bars">
        <For each={props.element.bars}>
          {(bar) => (
            <div class="display-bar">
              <span class="display-bar-label">{bar.label}</span>
              <svg class="display-bar-track" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
                <rect class="display-bar-fill" width={shareOfLargest(bar.value, largestValue()) * 100} height="10" rx="1" />
              </svg>
              <span class="display-bar-value">{displayCellText(bar.value)}</span>
            </div>
          )}
        </For>
      </div>
    </figure>
  );
}

function LineChartView(props: { element: ElementOf<'line-chart'> }): JSX.Element {
  const firstPoint = () => props.element.points[0];
  const lastPoint = () => props.element.points[props.element.points.length - 1];
  return (
    <figure class="display-line display-chart">
      <p class="display-chart-title">{props.element.title}</p>
      <svg class="display-line-plot" viewBox={`0 0 ${LINE_CHART_WIDTH} ${LINE_CHART_HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={props.element.points.map((point) => `${point.label} ${displayCellText(point.value)}`).join(', ')}>
        <polyline class="display-line-stroke" points={linePointsOf(props.element.points.map((point) => point.value))} vector-effect="non-scaling-stroke" />
      </svg>
      <figcaption class="display-line-axis">
        <span>{firstPoint()?.label}</span>
        <span>{lastPoint()?.label} {displayCellText(lastPoint()?.value ?? 0)}</span>
      </figcaption>
    </figure>
  );
}

type TreeNode = ElementOf<'tree'>['nodes'][number];

function CompareView(props: { sessionId: string | null; elements: ElementsById; element: ElementOf<'compare'> }): JSX.Element {
  return (
    <div class="display-compare">
      <For each={props.element.children}>
        {(childId, sideIndex) => (
          <section class="display-compare-side" data-tone={props.element.tones?.[sideIndex()] ?? 'neutral'} aria-label={props.element.labels[sideIndex()]}>
            <div class="display-compare-head">
              <h4 class="display-compare-label">{props.element.labels[sideIndex()]}</h4>
            </div>
            <ElementView sessionId={props.sessionId} elements={props.elements} elementId={childId} />
          </section>
        )}
      </For>
    </div>
  );
}

function CodeView(props: { element: ElementOf<'code'> }): JSX.Element {
  const marks = () => props.element.marks ?? [];
  const rows = () => codeRowsOf(props.element.code, props.element.firstLine, marks().map((mark) => mark.line));
  return (
    <figure class="display-code">
      <figcaption class="display-code-head">
        <span class="display-code-path">{props.element.path ?? ''}</span>
        <CopyButton size="small" variant="quiet" action="copy-display-code" accessibleLabel="Copy code" text={() => props.element.code} />
      </figcaption>
      <div class="display-code-well">
        <For each={rows()}>
          {(row) => (
            <div class="display-code-row" data-marked={row.pinNumber === null ? undefined : ''}>
              <span class="display-code-number">{row.lineNumber}</span>
              <code class="display-code-text">{row.text}<span class="display-code-pin" hidden={row.pinNumber === null}>{row.pinNumber ?? ''}</span></code>
            </div>
          )}
        </For>
      </div>
      <ol class="display-code-notes" hidden={marks().length === 0}>
        <For each={marks()}>{(mark, markIndex) => <li class="display-code-note"><span class="display-code-pin">{markIndex() + 1}</span><span>{mark.note}</span></li>}</For>
      </ol>
    </figure>
  );
}

function DiffFigure(props: { patch: string }): JSX.Element {
  const { patch } = props;
  const [file] = parseUnifiedDiff(patch);
  let isRemoved = false;
  let destroyDiff = (): void => {};
  const mountDiff = (host: HTMLElement): void => {
    mountPatchDiff(host, withBlankContextLines(patch), 'unified', 'wrap').then(
      (mounted) => {
        if (isRemoved) {
          mounted.destroy();
          return;
        }
        destroyDiff = mounted.destroy;
      },
      () => { host.textContent = patch; },
    );
  };
  onCleanup(() => {
    isRemoved = true;
    destroyDiff();
  });
  return (
    <figure class="display-code">
      <figcaption class="display-code-head display-diff-head">
        <span class="display-code-path">{file?.path ?? ''}</span>
        <span class="review-file-counts"><span class="review-add">+{file?.added ?? 0}</span><span class="review-del">-{file?.removed ?? 0}</span></span>
      </figcaption>
      <div class="display-code-well display-diff-well review-diff-body" ref={mountDiff} />
    </figure>
  );
}

function DiffView(props: { element: ElementOf<'diff'> }): JSX.Element {
  return <For each={[props.element.patch]}>{(patch) => <DiffFigure patch={patch} />}</For>;
}

function PageFrame(props: { element: ElementOf<'page'>; lastFittedHeight: FittedHeight }): JSX.Element {
  const picker = useDisplayPicker();
  let unmountPage = (): void => {};
  onCleanup(() => unmountPage());
  return <div class="display-page is-transparent" data-source={props.element.source.kind} ref={(host) => { unmountPage = mountDisplayPage(host, props.element, picker?.server() ?? HOME_SERVER, props.lastFittedHeight, picker); }} />;
}

function PageView(props: { element: ElementOf<'page'> }): JSX.Element {
  const lastFittedHeight: FittedHeight = { css: '' };
  return <For each={[JSON.stringify(props.element)]}>{() => <PageFrame element={props.element} lastFittedHeight={lastFittedHeight} />}</For>;
}

function QrView(props: { element: ElementOf<'qr'> }): JSX.Element {
  return (
    <figure class="display-qr">
      <span class="display-qr-label" hidden={props.element.label === undefined}>{props.element.label ?? ''}</span>
      <QrCode text={props.element.text} label={`QR code for ${props.element.label ?? props.element.text}`} />
      <figcaption class="display-qr-text"><LinkedText text={props.element.text} /></figcaption>
    </figure>
  );
}

function ChoicesView(props: { element: ElementOf<'choices'> }): JSX.Element {
  const reply = useDisplayReply();
  return (
    <ol class="display-choices">
      <For each={props.element.options}>
        {(option, optionIndex) => (
          <Show
            when={reply !== null}
            fallback={(
              <li class="display-choice" data-recommended={option.recommended ? '' : undefined}>
                <span class="display-choice-number">{optionIndex() + 1}</span>
                <span class="display-choice-label">{option.label}<Tag text={option.recommended ? 'Recommended' : ''} tone="accent" /></span>
                <span class="display-choice-cost">{option.cost ?? ''}</span>
                <span class="display-choice-detail" hidden={option.detail === undefined}><LinkedText text={option.detail ?? ''} /></span>
              </li>
            )}
          >
            <li class="display-choice display-choice-item" data-recommended={option.recommended ? '' : undefined}>
              <Pressable
                class="display-choice-button"
                data-action="pick-display-choice"
                disabled={reply?.state().phase === 'delivering'}
                onClick={() => reply?.send({ kind: 'choice', index: optionIndex() + 1, label: option.label })}
              >
                <span class="display-choice-number">{optionIndex() + 1}</span>
                <span class="display-choice-label">{option.label}<Tag text={option.recommended ? 'Recommended' : ''} tone="accent" /></span>
                <span class="display-choice-cost">{option.cost ?? ''}</span>
              </Pressable>
              <span class="display-choice-detail" hidden={option.detail === undefined}><LinkedText text={option.detail ?? ''} /></span>
            </li>
          </Show>
        )}
      </For>
    </ol>
  );
}

function CalloutView(props: { element: ElementOf<'callout'> }): JSX.Element {
  return (
    <aside class="display-callout" data-tone={props.element.tone}>
      <span class="display-callout-icon" aria-hidden="true" />
      <span class="display-callout-title"><LinkedText text={props.element.title} /></span>
      <span class="display-callout-text" hidden={props.element.text === undefined}><LinkedText text={props.element.text ?? ''} /></span>
    </aside>
  );
}

function DetailDisclosure(props: { detail: string | undefined; children: JSX.Element }): JSX.Element {
  return (
    <Switch fallback={props.children}>
      <Match when={props.detail}>
        {(detail) => (
          <Disclosure class="display-detail" summary={props.children}>
            <p class="display-detail-text"><LinkedText text={detail()} /></p>
          </Disclosure>
        )}
      </Match>
    </Switch>
  );
}

function TreeBranches(props: { branches: readonly TreeBranch<TreeNode>[] }): JSX.Element {
  return (
    <For each={props.branches}>
      {(branch) => (
        <li class="display-tree-item">
          <DetailDisclosure detail={branch.node.detail}>
            <span class="display-tree-node" data-tone={branch.node.tone ?? 'neutral'} data-branch={branch.children.length > 0 ? '' : undefined}>
              <span class="display-tree-label">{branch.node.label}</span>
              <span class="display-tree-note" hidden={branch.node.note === undefined}>{branch.node.note ?? ''}</span>
            </span>
          </DetailDisclosure>
          <ul class="display-tree-children" hidden={branch.children.length === 0}><TreeBranches branches={branch.children} /></ul>
        </li>
      )}
    </For>
  );
}

function TimelineView(props: { element: ElementOf<'timeline'> }): JSX.Element {
  return (
    <ol class="display-timeline">
      <For each={props.element.events}>
        {(event) => (
          <li class="display-timeline-event" data-tone={event.tone ?? 'neutral'}>
            <span class="display-timeline-when">{event.when}</span>
            <span class="display-timeline-dot" aria-hidden="true" />
            <DetailDisclosure detail={event.detail}><span class="display-timeline-label">{event.label}</span></DetailDisclosure>
          </li>
        )}
      </For>
    </ol>
  );
}

function FlowView(props: { elementId: string; element: ElementOf<'flow'> }): JSX.Element {
  const [openNodeId, setOpenNodeId] = createSignal<string | null>(null);
  const [labelHeights, setLabelHeights] = createSignal<ReadonlyMap<string, number>>();
  const layout = createMemo(() => flowLayoutOf(props.element, labelHeights()));
  let graph!: SVGSVGElement;
  createEffect(
    () => props.element.nodes.map((node) => [node.id, node.detail !== undefined]),
    () => {
      const labels = graph.querySelectorAll<HTMLSpanElement>('.display-flow-node-label');
      const observer = new ResizeObserver(() => {
        setLabelHeights(new Map(Array.from(labels, (label) => [label.dataset.nodeId ?? '', label.offsetHeight])));
      });
      for (const label of labels) observer.observe(label);
      return () => observer.disconnect();
    },
  );
  const arrowId = () => `display-flow-arrow-${props.elementId}`;
  const openNode = () => props.element.nodes.find((node) => node.id === openNodeId() && node.detail !== undefined);
  const toggleNode = (nodeId: string): void => {
    setOpenNodeId(openNodeId() === nodeId ? null : nodeId);
  };
  return (
    <figure class="display-flow">
      <svg ref={(element) => { graph = element; }} class="display-flow-graph" aria-label={props.element.nodes.map((node) => node.label).join(', ')} width="100%" height={layout().height}>
        <defs>
          <marker id={arrowId()} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path class="display-flow-arrowhead" d="M0 0L10 5L0 10z" />
          </marker>
        </defs>
        <For each={layout().edges} keyed={false}>
          {(edge) => <line class="display-flow-edge" data-dashed={edge().isDashed ? '' : undefined} x1={`${edge().fromPercent}%`} y1={edge().fromTop} x2={`${edge().toPercent}%`} y2={edge().toTop} marker-end={`url(#${arrowId()})`} />}
        </For>
        <For each={layout().edges.filter((edge) => edge.label !== undefined)} keyed={false}>
          {(edge) => <text class="display-flow-edge-label" x={`${(edge().fromPercent + edge().toPercent) / 2}%`} y={(edge().fromTop + edge().toTop) / 2} text-anchor="middle" dominant-baseline="middle">{edge().label}</text>}
        </For>
        <For each={layout().nodes} keyed={(place) => place.node.id}>
          {(place) => (
            <foreignObject x={`${place().centerPercent - place().widthPercent / 2}%`} y={place().top} width={`${place().widthPercent}%`} height={place().height}>
              <Switch fallback={<span class="display-flow-node" data-tone={place().node.tone ?? 'neutral'}><span class="display-flow-node-label" data-node-id={place().node.id}>{place().node.label}</span></span>}>
                <Match when={place().node.detail !== undefined}>
                  <Pressable class="display-flow-node" data-tone={place().node.tone ?? 'neutral'} data-has-detail="" aria-expanded={openNodeId() === place().node.id ? 'true' : 'false'} onClick={() => toggleNode(place().node.id)}><span class="display-flow-node-label" data-node-id={place().node.id}>{place().node.label}</span></Pressable>
                </Match>
              </Switch>
            </foreignObject>
          )}
        </For>
      </svg>
      <figcaption class="display-flow-detail" hidden={openNode() === undefined}>
        <span class="display-flow-detail-label">{openNode()?.label ?? ''}</span>
        <span class="display-flow-detail-text">{openNode()?.detail ?? ''}</span>
      </figcaption>
    </figure>
  );
}

function ElementView(props: { sessionId: string | null; elements: ElementsById; elementId: string }): JSX.Element {
  const element = () => props.elements[props.elementId];
  const ofType = <Type extends DisplayElement['type']>(type: Type): ElementOf<Type> | undefined => (element()?.type === type ? element() as ElementOf<Type> : undefined);
  return (
    <Switch fallback={<DisplayComponentView sessionId={props.sessionId} elementId={props.elementId} element={element()} />}>
      <Match when={ofType('stack')}>{(stack) => <div class="display-stack" data-direction={stack().direction ?? 'column'}><ChildViews sessionId={props.sessionId} elements={props.elements} childIds={stack().children} /></div>}</Match>
      <Match when={ofType('grid')}>{(grid) => <div class="display-grid" data-columns={grid().columns}><ChildViews sessionId={props.sessionId} elements={props.elements} childIds={grid().children} /></div>}</Match>
      <Match when={ofType('card')}>
        {(card) => (
          <section class="display-card" aria-label={card().title}>
            <h3 class="display-card-title" hidden={card().title === undefined}>{card().title ?? ''}</h3>
            <ChildViews sessionId={props.sessionId} elements={props.elements} childIds={card().children} />
          </section>
        )}
      </Match>
      <Match when={ofType('tabs')}>{(tabs) => <TabsView sessionId={props.sessionId} elements={props.elements} elementId={props.elementId} element={tabs()} />}</Match>
      <Match when={ofType('heading')}>{(heading) => <h3 class="display-heading">{heading().text}</h3>}</Match>
      <Match when={ofType('text')}>{(text) => <p class="display-text" data-muted={text().muted ? '' : undefined}><LinkedText text={text().text} /></p>}</Match>
      <Match when={ofType('metric')}>
        {(metric) => (
          <div class="display-stat">
            <span class="display-stat-value">{displayCellText(metric().value)}</span>
            <span class="display-stat-label">{metric().label}</span>
            <span class="display-stat-change" data-tone={metric().tone ?? 'neutral'} hidden={metric().change === undefined}>{metric().change ?? ''}</span>
          </div>
        )}
      </Match>
      <Match when={ofType('badge')}>{(badge) => <span class="display-badge"><Tag text={badge().text} tone={tagToneOf(badge().tone)} /></span>}</Match>
      <Match when={ofType('progress')}>
        {(progress) => (
          <div class="display-progress">
            <span class="display-progress-label">{progress().label}</span>
            <span class="display-progress-value">{progressText(progress().value, progress().max)}</span>
            <Meter value={progressShare(progress().value, progress().max)} label={progress().label} valueText={progressText(progress().value, progress().max)} />
          </div>
        )}
      </Match>
      <Match when={ofType('table')}>{(table) => <TableView element={table()} />}</Match>
      <Match when={ofType('bar-chart')}>{(barChart) => <BarChartView element={barChart()} />}</Match>
      <Match when={ofType('line-chart')}>{(lineChart) => <LineChartView element={lineChart()} />}</Match>
      <Match when={ofType('flow')}>{(flow) => <FlowView elementId={props.elementId} element={flow()} />}</Match>
      <Match when={ofType('compare')}>{(compare) => <CompareView sessionId={props.sessionId} elements={props.elements} element={compare()} />}</Match>
      <Match when={ofType('code')}>{(code) => <CodeView element={code()} />}</Match>
      <Match when={ofType('diff')}>{(diff) => <DiffView element={diff()} />}</Match>
      <Match when={ofType('tree')}>{(tree) => <ul class="display-tree"><TreeBranches branches={treeBranchesOf(tree().nodes)} /></ul>}</Match>
      <Match when={ofType('timeline')}>{(timeline) => <TimelineView element={timeline()} />}</Match>
      <Match when={ofType('image')}>{(image) => <PictureView element={image()} maxHeight={PICTURE_MAX_HEIGHT} />}</Match>
      <Match when={ofType('gallery')}>{(gallery) => <GalleryView pictures={gallery().pictures} />}</Match>
      <Match when={ofType('qr')}>{(qr) => <QrView element={qr()} />}</Match>
      <Match when={ofType('choices')}>
        {(choices) => (
          <Show when={isStructuredChoicesElement(choices())} fallback={<ChoicesView element={choices()} />}>
            <DisplayChoices sessionId={props.sessionId} elementId={props.elementId} element={choices()} />
          </Show>
        )}
      </Match>
      <Match when={ofType('page')}>{(page) => <PageView element={page()} />}</Match>
      <Match when={ofType('callout')}>{(callout) => <CalloutView element={callout()} />}</Match>
    </Switch>
  );
}

export function DisplayView(props: { sessionId?: string | null; display: SessionDisplay }): JSX.Element {
  return (
    <article class="display-view" aria-label={props.display.title}>
      <h2 class="display-view-title">{props.display.title}</h2>
      <ElementView sessionId={props.sessionId ?? null} elements={props.display.elements} elementId={props.display.root} />
    </article>
  );
}
