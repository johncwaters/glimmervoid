import type { JSX } from '@solidjs/web';
import { For, Match, Switch, createSignal, onCleanup, untrack } from 'solid-js';
import type { DisplayElement, SessionDisplay } from '#shared/contracts/session-displays.ts';
import type { SessionDoc } from '#shared/contracts/session.ts';
import { parseUnifiedDiff } from '#shared/unified-diff.ts';
import { WHITEBOARD_ASSET_ROUTE, boardMediaDrawnFilename, boardMediaOriginalFilename } from '#shared/contracts/whiteboard.ts';
import { onConnectionReturn } from '../connection-supervisor.ts';
import type { DocCloseCause } from '../doc-editor/doc-editor.ts';
import { nextReconnectDelayMs } from '../reconnect-backoff.ts';
import { mountPatchDiff } from '../review/diff-view.ts';
import { displayClosedAtOf, displayOf } from '../state/collections/session-displays.ts';
import { sessionDocsOf } from '../state/collections/session-docs.ts';
import { transferOverSocket } from '../transfer-socket.ts';
import { Button } from '../ui/Button.tsx';
import { CopyButton } from '../ui/CopyButton.tsx';
import { Meter } from '../ui/Meter.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { Tabs } from '../ui/Tabs.tsx';
import { Tag } from '../ui/Tag.tsx';
import { mountIsland } from '../ui/island.ts';
import type { DisplayDocClosedBy, DisplayDocHost } from './display-doc-editor.ts';
import { createDisplayDocEditor } from './display-doc-editor.ts';
import { DisplayPaneTrail, DisplayPickerShell, useDisplayPicker } from './DisplayElementPickerBar.tsx';
import { createDisplayPickerBridge, mountDisplayPage } from './display-page-frame.ts';
import type { DisplayPagePickerBridge, FittedHeight } from './display-page-frame.ts';
import type { TreeBranch } from './display-pane-core.ts';
import { FLOW_NODE_HEIGHT, LINE_CHART_HEIGHT, LINE_CHART_WIDTH, withBlankContextLines, codeRowsOf, flowLayoutOf, displayCellText, displayOfItem, docOfItem, linePointsOf, paneItemOf, progressShare, progressText, shareOfLargest, tagToneOf, textRunsOf, treeBranchesOf } from './display-pane-core.ts';

type ElementOf<Type extends DisplayElement['type']> = Extract<DisplayElement, { type: Type }>;
type ElementsById = Readonly<Record<string, DisplayElement>>;

interface DisplayPaneSlots {
  titleSlot: HTMLElement;
  trailSlot: HTMLElement;
  body: HTMLElement;
}

interface DisplayPaneActions {
  onClose: () => void;
}

function ChildViews(props: { elements: ElementsById; childIds: readonly string[] }): JSX.Element {
  return <For each={props.childIds}>{(childId) => <ElementView elements={props.elements} elementId={childId} />}</For>;
}

function TabsView(props: { elements: ElementsById; elementId: string; element: ElementOf<'tabs'> }): JSX.Element {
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
        <ElementView elements={props.elements} elementId={props.element.children[shownIndex()] ?? ''} />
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
                    const cell = () => row[columnIndex()] ?? '';
                    return <td data-numeric={typeof cell() === 'number' ? '' : undefined}>{typeof cell() === 'number' ? displayCellText(cell()) : <LinkedText text={String(cell())} />}</td>;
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

function CompareView(props: { elements: ElementsById; element: ElementOf<'compare'> }): JSX.Element {
  return (
    <div class="display-compare">
      <For each={props.element.children}>
        {(childId, sideIndex) => (
          <section class="display-compare-side" data-tone={props.element.tones?.[sideIndex()] ?? 'neutral'} aria-label={props.element.labels[sideIndex()]}>
            <h4 class="display-compare-label">{props.element.labels[sideIndex()]}</h4>
            <ElementView elements={props.elements} elementId={childId} />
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

type PicturePhase = 'loading' | 'failed' | 'shown';

const PICTURE_STATUS_TEXT: Readonly<Record<PicturePhase, string>> = { loading: 'Loading picture', failed: 'Picture did not load. Trying again.', shown: '' };

const PICTURE_REQUEST_HEAD_START_MS = 1000;
const PICTURE_SILENCE_LIMIT_MS = 5000;

function PictureFrame(props: { element: ElementOf<'image'> }): JSX.Element {
  const [phase, setPhase] = createSignal<PicturePhase>('loading');
  const [transferredUrl, setTransferredUrl] = createSignal<string | null>(null);
  let runningTransfer = new AbortController();
  let failuresInARow = 0;
  let transferTimer: number | null = null;
  const media = () => ({ ...props.element, kind: 'image' as const });
  const originalUrl = () => `${WHITEBOARD_ASSET_ROUTE}/${boardMediaOriginalFilename(media())}`;
  const drawnFilename = () => boardMediaDrawnFilename(media()) ?? boardMediaOriginalFilename(media());
  const drawnUrl = () => `${WHITEBOARD_ASSET_ROUTE}/${drawnFilename()}`;
  const releaseTransferredUrl = (): void => {
    const url = untrack(transferredUrl);
    if (url !== null) URL.revokeObjectURL(url);
  };
  const stopTransfer = (): void => {
    if (transferTimer !== null) window.clearTimeout(transferTimer);
    transferTimer = null;
    runningTransfer.abort();
  };
  const transferAfter = (delayMs: number): void => {
    stopTransfer();
    transferTimer = window.setTimeout(() => { void transferPicture(); }, delayMs);
  };
  const retryAfterFailure = (): void => {
    setPhase('failed');
    transferAfter(nextReconnectDelayMs(failuresInARow));
    failuresInARow += 1;
  };
  const transferPicture = async (): Promise<void> => {
    stopTransfer();
    const transfer = new AbortController();
    runningTransfer = transfer;
    const outcome = await transferOverSocket({ kind: 'picture', filename: untrack(drawnFilename) }, { silenceLimitMs: PICTURE_SILENCE_LIMIT_MS, signal: transfer.signal });
    if (transfer.signal.aborted) return;
    if (outcome.kind === 'lost' || outcome.status !== 200) {
      retryAfterFailure();
      return;
    }
    releaseTransferredUrl();
    setTransferredUrl(URL.createObjectURL(outcome.body));
  };
  const transferOnReturn = (): void => {
    if (untrack(phase) === 'shown') return;
    failuresInARow = 0;
    setPhase('loading');
    void transferPicture();
  };
  const noteShown = (): void => {
    setPhase('shown');
    stopTransfer();
    releaseTransferredUrl();
  };
  transferAfter(PICTURE_REQUEST_HEAD_START_MS);
  const stopWatchingReturns = onConnectionReturn(transferOnReturn);
  onCleanup(() => {
    stopTransfer();
    stopWatchingReturns();
    releaseTransferredUrl();
  });
  return (
    <a class="display-image" data-phase={phase()} href={originalUrl()} target="_blank" rel="noopener">
      <img class="display-image-picture" src={transferredUrl() ?? drawnUrl()} width={props.element.width} height={props.element.height} alt={props.element.alt} onLoad={noteShown} onError={retryAfterFailure} />
      <span class="display-image-status" hidden={phase() === 'shown'}>{PICTURE_STATUS_TEXT[phase()]}</span>
    </a>
  );
}

function ImageView(props: { element: ElementOf<'image'> }): JSX.Element {
  return <For each={[props.element.asset]}>{() => <PictureFrame element={props.element} />}</For>;
}

function PageFrame(props: { element: ElementOf<'page'>; lastFittedHeight: FittedHeight }): JSX.Element {
  const picker = useDisplayPicker();
  let unmountPage = (): void => {};
  onCleanup(() => unmountPage());
  return <div class="display-page is-transparent" data-source={props.element.source.kind} ref={(host) => { unmountPage = mountDisplayPage(host, props.element, props.lastFittedHeight, picker); }} />;
}

function PageView(props: { element: ElementOf<'page'> }): JSX.Element {
  const lastFittedHeight: FittedHeight = { css: '' };
  return <For each={[JSON.stringify(props.element)]}>{() => <PageFrame element={props.element} lastFittedHeight={lastFittedHeight} />}</For>;
}

function DetailDisclosure(props: { detail: string | undefined; children: JSX.Element }): JSX.Element {
  return (
    <Switch fallback={props.children}>
      <Match when={props.detail}>
        {(detail) => (
          <details class="display-detail">
            <summary class="display-detail-summary">{props.children}</summary>
            <p class="display-detail-text"><LinkedText text={detail()} /></p>
          </details>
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
  const layout = () => flowLayoutOf(props.element);
  const arrowId = () => `display-flow-arrow-${props.elementId}`;
  const openNode = () => props.element.nodes.find((node) => node.id === openNodeId() && node.detail !== undefined);
  const toggleNode = (nodeId: string): void => {
    setOpenNodeId(openNodeId() === nodeId ? null : nodeId);
  };
  return (
    <figure class="display-flow">
      <svg class="display-flow-graph" aria-label={props.element.nodes.map((node) => node.label).join(', ')} width="100%" height={layout().height}>
        <defs>
          <marker id={arrowId()} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path class="display-flow-arrowhead" d="M0 0L10 5L0 10z" />
          </marker>
        </defs>
        <For each={layout().edges}>
          {(edge) => <line class="display-flow-edge" data-dashed={edge.isDashed ? '' : undefined} x1={`${edge.fromPercent}%`} y1={edge.fromTop} x2={`${edge.toPercent}%`} y2={edge.toTop} marker-end={`url(#${arrowId()})`} />}
        </For>
        <For each={layout().edges.filter((edge) => edge.label !== undefined)}>
          {(edge) => <text class="display-flow-edge-label" x={`${(edge.fromPercent + edge.toPercent) / 2}%`} y={(edge.fromTop + edge.toTop) / 2} text-anchor="middle" dominant-baseline="middle">{edge.label}</text>}
        </For>
        <For each={layout().nodes}>
          {(place) => (
            <foreignObject x={`${place.centerPercent - place.widthPercent / 2}%`} y={place.top} width={`${place.widthPercent}%`} height={FLOW_NODE_HEIGHT}>
              <Switch fallback={<span class="display-flow-node" data-tone={place.node.tone ?? 'neutral'}><span class="display-flow-node-label">{place.node.label}</span></span>}>
                <Match when={place.node.detail !== undefined}>
                  <Pressable class="display-flow-node" data-tone={place.node.tone ?? 'neutral'} data-has-detail="" aria-expanded={openNodeId() === place.node.id ? 'true' : 'false'} onClick={() => toggleNode(place.node.id)}><span class="display-flow-node-label">{place.node.label}</span></Pressable>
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

function ElementView(props: { elements: ElementsById; elementId: string }): JSX.Element {
  const element = () => props.elements[props.elementId];
  const ofType = <Type extends DisplayElement['type']>(type: Type): ElementOf<Type> | undefined => (element()?.type === type ? element() as ElementOf<Type> : undefined);
  return (
    <Switch>
      <Match when={ofType('stack')}>{(stack) => <div class="display-stack" data-direction={stack().direction ?? 'column'}><ChildViews elements={props.elements} childIds={stack().children} /></div>}</Match>
      <Match when={ofType('grid')}>{(grid) => <div class="display-grid" data-columns={grid().columns}><ChildViews elements={props.elements} childIds={grid().children} /></div>}</Match>
      <Match when={ofType('card')}>
        {(card) => (
          <section class="display-card" aria-label={card().title}>
            <h3 class="display-card-title" hidden={card().title === undefined}>{card().title ?? ''}</h3>
            <ChildViews elements={props.elements} childIds={card().children} />
          </section>
        )}
      </Match>
      <Match when={ofType('tabs')}>{(tabs) => <TabsView elements={props.elements} elementId={props.elementId} element={tabs()} />}</Match>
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
      <Match when={ofType('compare')}>{(compare) => <CompareView elements={props.elements} element={compare()} />}</Match>
      <Match when={ofType('code')}>{(code) => <CodeView element={code()} />}</Match>
      <Match when={ofType('diff')}>{(diff) => <DiffView element={diff()} />}</Match>
      <Match when={ofType('tree')}>{(tree) => <ul class="display-tree"><TreeBranches branches={treeBranchesOf(tree().nodes)} /></ul>}</Match>
      <Match when={ofType('timeline')}>{(timeline) => <TimelineView element={timeline()} />}</Match>
      <Match when={ofType('image')}>{(image) => <ImageView element={image()} />}</Match>
      <Match when={ofType('page')}>{(page) => <PageView element={page()} />}</Match>
      <Match when={ofType('callout')}>
        {(callout) => (
          <aside class="display-callout" data-tone={callout().tone}>
            <span class="display-callout-icon" aria-hidden="true" />
            <span class="display-callout-title"><LinkedText text={callout().title} /></span>
            <span class="display-callout-text" hidden={callout().text === undefined}><LinkedText text={callout().text ?? ''} /></span>
          </aside>
        )}
      </Match>
    </Switch>
  );
}

function DisplayView(props: { display: SessionDisplay }): JSX.Element {
  return (
    <article class="display-view" aria-label={props.display.title}>
      <h2 class="display-view-title">{props.display.title}</h2>
      <ElementView elements={props.display.elements} elementId={props.display.root} />
    </article>
  );
}

function DocCard(props: { doc: SessionDoc; onEdit: () => void }): JSX.Element {
  return (
    <section class="display-card display-doc" aria-label={props.doc.name}>
      <h3 class="display-card-title">{props.doc.name}</h3>
      <span class="display-doc-path">{props.doc.path}</span>
      <Button variant="secondary" size="small" label="Edit" action="edit-session-doc" onClick={() => props.onEdit()} />
    </section>
  );
}

function DisplayPaneContent(props: { sessionId: string | null; onEditDoc: () => void; picker: DisplayPagePickerBridge }): JSX.Element {
  const paneItems = () => {
    if (props.sessionId === null) return [];
    const paneItem = paneItemOf(displayOf(props.sessionId), sessionDocsOf(props.sessionId), displayClosedAtOf(props.sessionId));
    return paneItem === null ? [] : [paneItem];
  };
  return (
    <DisplayPickerShell resetKey={`${props.sessionId ?? ''}:${paneItems()[0]?.key ?? ''}`} picker={props.picker}>
      <For each={paneItems()} keyed={(item) => item.key}>
        {(item) => (
          <Switch>
            <Match when={displayOfItem(item())}>{(display) => <DisplayView display={display()} />}</Match>
            <Match when={docOfItem(item())}>{(doc) => <DocCard doc={doc()} onEdit={props.onEditDoc} />}</Match>
          </Switch>
        )}
      </For>
    </DisplayPickerShell>
  );
}

function openDocPaneHost(body: HTMLElement, onClosed: (closedBy: DisplayDocClosedBy) => void): DisplayDocHost {
  const panel = document.createElement('div');
  panel.className = 'doc-editor display-doc-editor';
  panel.tabIndex = -1;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'false');
  const titleId = `display-doc-title-${crypto.randomUUID()}`;
  panel.setAttribute('aria-labelledby', titleId);
  let isClosed = false;
  let afterRequestedClose: (() => void) | null = null;
  let externalCloseHandler: (() => void) | null = null;
  let closeRequestHandler: ((afterClose: () => void, isStillWanted: () => boolean) => void) | null = null;
  const close = (closedBy?: DocCloseCause): void => {
    if (isClosed) return;
    isClosed = true;
    if (document.fullscreenElement === panel) void document.exitFullscreen();
    externalCloseHandler?.();
    panel.remove();
    const afterClose = afterRequestedClose;
    afterRequestedClose = null;
    if (closedBy === 'operator') { onClosed('operator'); return; }
    if (afterClose) { afterClose(); return; }
    onClosed('another-opener');
  };
  body.append(panel);
  return {
    panel,
    titleId,
    close,
    isClosed: () => isClosed,
    onExternalClose: (handler) => { externalCloseHandler = handler; },
    onCloseRequest: (handler) => { closeRequestHandler = handler; },
    requestClose: (afterClose: () => void) => {
      if (isClosed) { afterClose(); return; }
      afterRequestedClose = afterClose;
      if (!closeRequestHandler) { close(); return; }
      closeRequestHandler(() => {}, () => afterRequestedClose !== null);
    },
    cancelCloseRequest: () => { afterRequestedClose = null; },
  };
}

export function mountDisplayPane(slots: DisplayPaneSlots, readSessionId: () => string | null, actions: DisplayPaneActions): { syncDocEditor: () => void } {
  const { syncDocEditor, editShownDoc, closeDocEditorThen } = createDisplayDocEditor((onClosed) => openDocPaneHost(slots.body, onClosed), readSessionId, actions.onClose);
  const picker = createDisplayPickerBridge(readSessionId);
  mountIsland(slots.trailSlot, () => <DisplayPaneTrail sessionId={readSessionId()} picker={picker} onClose={() => closeDocEditorThen(() => { picker.reset(); actions.onClose(); })} />);
  mountIsland(slots.body, () => <DisplayPaneContent sessionId={readSessionId()} onEditDoc={editShownDoc} picker={picker} />);
  return { syncDocEditor };
}
