import { Match, Show, Switch, createMemo, flush, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { Board, LinkStateOfBox, Op } from '#shared/contracts/whiteboard.ts';
import type { BoardLayout } from '#shared/whiteboard-layout-core.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import {
  selectedElementsOf,
  soleSelectedElementOf,
} from './board-inspect-core.ts';
import type { BoardInspectorOptions, FieldCommit, InspectChoice } from './board-inspect-core.ts';
import { BoardInspectActions } from './inspect/BoardInspectActions.tsx';
import { BoardInspectBox } from './inspect/BoardInspectBox.tsx';
import { BoardInspectFrame } from './inspect/BoardInspectFrame.tsx';
import { BoardInspectReview } from './inspect/BoardInspectReview.tsx';
import { BoardInspectSettings } from './inspect/BoardInspectSettings.tsx';
import { BoardInspectWire } from './inspect/BoardInspectWire.tsx';
import { InspectorResyncContext } from './inspect/inspector-resync.ts';

interface InspectorSnapshot {
  board: Board | null;
  layout: BoardLayout | null;
  selectedIds: ReadonlySet<string>;
  codeSessionChoices: readonly InspectChoice[];
  linkState: LinkStateOfBox | null;
  mode: 'selection' | 'settings';
  resyncSeq: number;
}

type SyncedInspectorSnapshot = ReturnType<typeof createSyncedSignal<InspectorSnapshot>>;

interface BoardInspectorViewProps {
  container: HTMLElement;
  snapshot: SyncedInspectorSnapshot;
  options: BoardInspectorOptions;
  onSendOps: (ops: Op[]) => void;
  onCloseSettings: () => void;
}

function BoardInspectorView(props: BoardInspectorViewProps): JSX.Element {
  const current = () => props.snapshot.read();

  onSettled(() => {
    const closeSettingsOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || props.snapshot.peek().mode !== 'settings') return;
      event.preventDefault();
      props.onCloseSettings();
    };
    props.container.addEventListener('keydown', closeSettingsOnEscape);
    return () => props.container.removeEventListener('keydown', closeSettingsOnEscape);
  });

  const selected = createMemo(() => {
    const state = current();
    return state.board ? selectedElementsOf(state.board, state.selectedIds) : [];
  });
  const soleElement = createMemo(() => {
    const state = current();
    return state.board ? soleSelectedElementOf(state.board, state.selectedIds) : null;
  });
  const soleElementId = createMemo(() => soleElement()?.id ?? null);

  const resyncSeq = createMemo(() => current().resyncSeq);

  return (
    <InspectorResyncContext value={resyncSeq}>
      <Show when={current().board}>
      {(board) => (
        <Switch>
          <Match when={current().selectedIds.size > 1}>
            <h3 class="wb-inspect-heading">{selected().length} selected</h3>
            <BoardInspectActions selected={selected()} actions={props.options} />
          </Match>
          <Match when={soleElementId()} keyed>
            {(elementId) => {
              const set: FieldCommit = (fields) => props.onSendOps([{ op: 'set', id: elementId, fields }]);
              const latest = () => props.options.currentBoard()?.elements.get(elementId);
              const box = createMemo(() => {
                const element = soleElement();
                return element?.kind === 'box' ? element : null;
              });
              const wire = createMemo(() => {
                const element = soleElement();
                return element?.kind === 'wire' ? element : null;
              });
              const frame = createMemo(() => {
                const element = soleElement();
                return element?.kind === 'frame' ? element : null;
              });
              const reviewSection = (
                <Show when={soleElement()}>
                  {(element) => <BoardInspectReview board={board()} element={element()} openRef={props.options.openRef} />}
                </Show>
              );
              return (
                <>
                  <Switch>
                    <Match when={box()}>
                      {(currentBox) => (
                        <BoardInspectBox
                          box={currentBox()}
                          latest={latest}
                          layout={current().layout}
                          linkState={current().linkState}
                          reviewSection={reviewSection}
                          set={set}
                        />
                      )}
                    </Match>
                    <Match when={wire()}>
                      {(currentWire) => <BoardInspectWire wire={currentWire()} reviewSection={reviewSection} set={set} />}
                    </Match>
                    <Match when={frame()}>
                      {(currentFrame) => <BoardInspectFrame frame={currentFrame()} reviewSection={reviewSection} set={set} />}
                    </Match>
                    <Match when={soleElement()?.kind === 'stroke'}>
                      <h3 class="wb-inspect-heading">Ink</h3>
                      {reviewSection}
                    </Match>
                  </Switch>
                  <BoardInspectActions selected={selected()} actions={props.options} />
                </>
              );
            }}
          </Match>
          <Match when={current().mode === 'settings'}>
            <BoardInspectSettings
              board={board()}
              latestBoard={props.options.currentBoard}
              codeSessionChoices={current().codeSessionChoices}
              onSendOps={props.onSendOps}
              onClose={props.onCloseSettings}
            />
          </Match>
        </Switch>
      )}
    </Show>
    </InspectorResyncContext>
  );
}

export function createBoardInspector(options: BoardInspectorOptions) {
  const { container } = options;
  container.setAttribute('aria-label', 'Properties');
  let paintedSelectedIds: ReadonlySet<string> = new Set();
  let mode: 'selection' | 'settings' = 'selection';
  let resyncSeq = 0;

  const snapshot = createSyncedSignal<InspectorSnapshot>({
    board: null,
    layout: null,
    selectedIds: new Set(),
    codeSessionChoices: [],
    linkState: null,
    mode: 'selection',
    resyncSeq: 0,
  });

  const send = (ops: Op[]) => {
    void options.sendOps(ops).then((isSent) => {
      if (isSent) return;
      resyncSeq += 1;
      paint(paintedSelectedIds);
    });
  };

  function paint(selectedIds: ReadonlySet<string>): void {
    paintedSelectedIds = selectedIds;
    if (selectedIds.size > 0) mode = 'selection';
    const board = options.currentBoard();
    const resolvedSelected = board ? selectedElementsOf(board, selectedIds) : [];
    const isHidden = !board || (resolvedSelected.length === 0 && mode !== 'settings');
    container.hidden = isHidden;
    if (isHidden) {
      snapshot.update({ board: null, layout: null, selectedIds, codeSessionChoices: [], linkState: null, mode, resyncSeq });
      return;
    }
    const sole = soleSelectedElementOf(board, selectedIds);
    snapshot.update({
      board,
      layout: options.layout(),
      selectedIds: new Set(selectedIds),
      codeSessionChoices: options.codeSessionChoices(),
      linkState: sole ? options.linkStateOf(sole.id) : null,
      mode,
      resyncSeq,
    });
  }

  function openBoardSettings(): void {
    mode = 'settings';
    paint(paintedSelectedIds);
    flush();
    container.querySelector<HTMLElement>('[data-field="board-caption"]')?.focus();
  }

  function closeBoardSettings(): void {
    if (mode !== 'settings') return;
    mode = 'selection';
    paint(paintedSelectedIds);
  }

  mountIsland(
    container,
    () => (
      <BoardInspectorView
        container={container}
        snapshot={snapshot}
        options={options}
        onSendOps={send}
        onCloseSettings={closeBoardSettings}
      />
    ),
    { lifecycleHost: document.body },
  );

  return { paint, openBoardSettings, closeBoardSettings };
}

export type BoardInspector = ReturnType<typeof createBoardInspector>;
