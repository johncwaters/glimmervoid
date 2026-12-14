import type { FocusLayout, Pane } from '#shared/contracts/focus-layout.ts';
import { For, Show, createEffect, createMemo, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { getFocusLayout, setFocusLayout } from '../ui-prefs.ts';
import { cssRectOf, drawnPanesOf, dropZoneAt, hasPaneLeft, isPaneLeaving, leavingPanesOf, movePane, placedPanesOf, resizeSplit, resizeVisiblePair, splitPositionOf, visibleLayout, withoutLeavingPane } from './pane-layout-core.ts';
import type { DropZone, PaneRect, PlacedDivider, PlacedPane } from './pane-layout-core.ts';

const DIVIDER_KEY_STEP = 0.05;
const UNEDITABLE_DRAG_TARGETS = 'input, textarea, select, button, [contenteditable="true"]';
const PANE_DRAG_MIME = 'application/x-glimmervoid-pane';
const PANE_LABELS: Readonly<Record<Pane, string>> = { terminal: 'Agent pane', board: 'Board pane', display: 'Display pane', shell: 'Terminal pane' };
const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
const KEY_STEPS: Readonly<Record<string, number>> = { ArrowLeft: -DIVIDER_KEY_STEP, ArrowUp: -DIVIDER_KEY_STEP, ArrowRight: DIVIDER_KEY_STEP, ArrowDown: DIVIDER_KEY_STEP };

interface PaneSlots {
  leadSlot: HTMLElement;
  titleSlot: HTMLElement;
  trailSlot: HTMLElement;
  body: HTMLElement;
}

interface OutsidePaneDrop {
  paneOfDrag: (event: DragEvent) => Pane | null;
  onDrop: (pane: Pane, event: DragEvent) => void;
}

interface DropTarget {
  pane: Pane;
  zone: DropZone;
}

export interface PaneLayout {
  element: HTMLElement;
  windowOf: (pane: Pane) => PaneSlots;
  showPanes: (shownPanes: ReadonlySet<Pane>) => void;
  onPaneDrag: (listener: (draggedPane: Pane | null) => void) => void;
  onPaneFocus: (listener: (pane: Pane) => void) => void;
  draggedPane: () => Pane | null;
  acceptOutsideDrops: (source: OutsidePaneDrop) => void;
}

function placedAt(rect: () => PaneRect | undefined): (element: HTMLElement) => void {
  let placedElement: HTMLElement | undefined;
  const place = (currentRect: PaneRect | undefined): void => {
    if (!placedElement || !currentRect) return;
    for (const [side, length] of Object.entries(cssRectOf(currentRect))) placedElement.style.setProperty(`--pane-${side}`, length);
  };
  createEffect(rect, place);
  return (element) => {
    placedElement = element;
    place(rect());
  };
}

interface PaneWindowProps {
  pane: Pane;
  placed: PlacedPane | undefined;
  isLeaving: boolean;
  dropZone: DropZone | undefined;
  keepSlots: (slots: PaneSlots) => void;
  onLeft: () => void;
  onDragStart: (event: DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent, element: HTMLElement) => void;
  onDragLeave: () => void;
  onFocusIn: () => void;
  onDrop: (event: DragEvent, element: HTMLElement) => void;
}

function PaneWindow(props: PaneWindowProps): JSX.Element {
  const slots: Partial<PaneSlots> = {};
  const keep = (slot: Partial<PaneSlots>): void => {
    Object.assign(slots, slot);
    const { leadSlot, titleSlot, trailSlot, body } = slots;
    if (leadSlot && titleSlot && trailSlot && body) props.keepSlots({ leadSlot, titleSlot, trailSlot, body });
  };
  return (
    <section
      class="pane-group"
      aria-label={PANE_LABELS[props.pane]}
      data-pane={props.pane}
      data-drop-zone={props.dropZone}
      data-leaving={props.isLeaving ? '' : undefined}
      inert={props.isLeaving}
      ref={placedAt(() => props.placed?.rect)}
      onTransitionEnd={(event) => {
        if (hasPaneLeft(props.isLeaving, event.target === event.currentTarget, event.propertyName)) props.onLeft();
      }}
      onDragStart={(event) => {
        if (event.target instanceof Element && event.target.closest('.pane-header')) props.onDragStart(event);
      }}
      onDragEnd={() => props.onDragEnd()}
      onFocusIn={() => props.onFocusIn()}
      onDragOver={(event) => props.onDragOver(event, event.currentTarget)}
      onDragLeave={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        props.onDragLeave();
      }}
      onDrop={(event) => props.onDrop(event, event.currentTarget)}
    >
      <div class="pane-header" draggable="true">
        <div class="pane-lead" ref={(leadSlot) => keep({ leadSlot })} />
        <div class="pane-title" ref={(titleSlot) => keep({ titleSlot })} />
        <div class="pane-trail" ref={(trailSlot) => keep({ trailSlot })} />
      </div>
      <div class="pane-body" id={`focus-pane-${props.pane}`} ref={(body) => keep({ body })} />
    </section>
  );
}

interface PaneDividerProps {
  divider: PlacedDivider;
  onMove: (shares: number[]) => void;
  onSettle: () => void;
  hostRect: () => DOMRect;
}

function PaneDivider(props: PaneDividerProps): JSX.Element {
  const isHeld = createSyncedSignal(false);
  const shares = () => props.divider.split.shares;
  const finishResize = (event: PointerEvent & { currentTarget: HTMLElement }): void => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    isHeld.update(false);
    props.onSettle();
  };
  return (
    <hr
      class="pane-divider"
      aria-label="Resize panes"
      aria-orientation={props.divider.split.direction === 'row' ? 'vertical' : 'horizontal'}
      aria-valuenow={String(Math.round((shares()[props.divider.dividerIndex] ?? 0) * 100))}
      tabindex="0"
      data-dragging={isHeld.read() ? 'true' : undefined}
      ref={placedAt(() => props.divider.rect)}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        isHeld.update(true);
        event.preventDefault();
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const host = props.hostRect();
        const position = splitPositionOf(props.divider, { x: event.clientX - host.left, y: event.clientY - host.top }, host);
        props.onMove(resizeVisiblePair(shares(), props.divider.dividerIndex, position));
      }}
      onPointerUp={finishResize}
      onPointerCancel={finishResize}
      onKeyDown={(event) => {
        const step = KEY_STEPS[event.key];
        if (step === undefined) return;
        event.preventDefault();
        const dividerIndex = props.divider.dividerIndex;
        const start = shares().slice(0, dividerIndex + 1).reduce((sum, share) => sum + share, 0);
        props.onMove(resizeVisiblePair(shares(), dividerIndex, start + step));
        props.onSettle();
      }}
    />
  );
}

export function createPaneLayout(): PaneLayout {
  const element = document.createElement('div');
  element.className = 'pane-layout';
  const layout = createSyncedSignal<FocusLayout>(getFocusLayout());
  const shownPanes = createSyncedSignal<ReadonlySet<Pane>>(new Set<Pane>(['terminal']));
  const leavingPanes = createSyncedSignal<ReadonlySet<Pane>>(new Set<Pane>());
  const dropTarget = createSyncedSignal<DropTarget | null>(null);
  const slotsByPane = new Map<Pane, PaneSlots>();
  const paneDragListeners: ((draggedPane: Pane | null) => void)[] = [];
  const paneFocusListeners: ((pane: Pane) => void)[] = [];
  let draggedPane: Pane | null = null;
  let outsideDrop: OutsidePaneDrop | null = null;

  const paneOfDrag = (event: DragEvent): Pane | null => draggedPane ?? outsideDrop?.paneOfDrag(event) ?? null;
  const incomingPaneOver = (targetPane: Pane, event: DragEvent): Pane | null => {
    const incomingPane = paneOfDrag(event);
    return incomingPane === targetPane ? null : incomingPane;
  };
  const zoneIn = (event: DragEvent, paneElement: HTMLElement): DropZone => {
    const rect = paneElement.getBoundingClientRect();
    return dropZoneAt(event.clientX - rect.left, event.clientY - rect.top, rect);
  };
  const setDraggedPane = (pane: Pane | null): void => {
    if (draggedPane === pane) return;
    draggedPane = pane;
    element.toggleAttribute('data-dragging', pane !== null);
    if (pane === null) dropTarget.update(null);
    for (const listener of paneDragListeners) listener(pane);
  };
  const dropOn = (targetPane: Pane, event: DragEvent, paneElement: HTMLElement): void => {
    dropTarget.update(null);
    const movedPane = incomingPaneOver(targetPane, event);
    if (movedPane === null) return;
    event.preventDefault();
    const zone = zoneIn(event, paneElement);
    const isOutsideDrop = draggedPane === null;
    setDraggedPane(null);
    if (isOutsideDrop) outsideDrop?.onDrop(movedPane, event);
    layout.update((current) => movePane(current, movedPane, targetPane, zone));
    setFocusLayout(layout.peek());
    flush();
  };

  function Layout(): JSX.Element {
    const placedPanes = createMemo(() => placedPanesOf(visibleLayout(layout.read(), shownPanes.read())));
    const drawnPanes = createMemo(() => drawnPanesOf(placedPanes(), leavingPanes.read(), shownPanes.read()));
    const windowOf = (pane: Pane): JSX.Element => (
      <PaneWindow
        pane={pane}
        placed={placedPanes().find((placed) => placed.pane === pane)}
        isLeaving={isPaneLeaving(pane, leavingPanes.read(), shownPanes.read())}
        onLeft={() => {
          leavingPanes.update((leaving) => withoutLeavingPane(leaving, pane));
          flush();
        }}
        dropZone={dropTarget.read()?.pane === pane ? dropTarget.read()?.zone : undefined}
        keepSlots={(slots) => { slotsByPane.set(pane, slots); }}
        onDragStart={(event) => {
          if (event.target instanceof Element && event.target.closest(UNEDITABLE_DRAG_TARGETS)) {
            event.preventDefault();
            return;
          }
          event.dataTransfer?.setData(PANE_DRAG_MIME, pane);
          if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
          setDraggedPane(pane);
        }}
        onDragEnd={() => setDraggedPane(null)}
        onFocusIn={() => { for (const listener of paneFocusListeners) listener(pane); }}
        onDragOver={(event, paneElement) => {
          if (incomingPaneOver(pane, event) === null) return;
          event.preventDefault();
          const zone = zoneIn(event, paneElement);
          dropTarget.update((current) => (current?.pane === pane && current.zone === zone ? current : { pane, zone }));
        }}
        onDragLeave={() => dropTarget.update((current) => (current?.pane === pane ? null : current))}
        onDrop={(event, paneElement) => dropOn(pane, event, paneElement)}
      />
    );
    const windowByPane: Readonly<Record<Pane, JSX.Element>> = { terminal: windowOf('terminal'), board: windowOf('board'), display: windowOf('display'), shell: windowOf('shell') };
    const resizeTo = (divider: PlacedDivider, shares: number[]): void => {
      layout.update((current) => resizeSplit(current, divider.split, shares));
      flush();
    };
    return (
      <For each={drawnPanes()} keyed={(drawn) => drawn.pane}>
        {(placed) => (
          <>
            <Show when={placed().divider}>
              {(divider) => (
                <PaneDivider
                  divider={divider()}
                  onMove={(shares) => resizeTo(divider(), shares)}
                  onSettle={() => setFocusLayout(layout.peek())}
                  hostRect={() => element.getBoundingClientRect()}
                />
              )}
            </Show>
            {windowByPane[placed().pane]}
          </>
        )}
      </For>
    );
  }

  mountIsland(element, () => <Layout />, { lifecycleHost: document.body });

  return {
    element,
    windowOf: (pane) => {
      const slots = slotsByPane.get(pane);
      if (!slots) throw new Error(`the ${pane} pane has no window`);
      return slots;
    },
    showPanes: (nextShownPanes) => {
      leavingPanes.update(leavingPanesOf(shownPanes.peek(), nextShownPanes, reducedMotion?.matches === true));
      shownPanes.update(nextShownPanes);
      flush();
    },
    onPaneDrag: (listener) => { paneDragListeners.push(listener); },
    onPaneFocus: (listener) => { paneFocusListeners.push(listener); },
    draggedPane: () => draggedPane,
    acceptOutsideDrops: (source) => { outsideDrop = source; },
  };
}
