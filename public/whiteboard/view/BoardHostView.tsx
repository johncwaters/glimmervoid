import { flush } from 'solid-js';
import type { BoardMediaLayer } from '../board-media-layer.ts';
import { Button } from '../../ui/Button.tsx';
import { EmptyState } from '../../ui/EmptyState.tsx';
import { mountIsland } from '../../ui/island.ts';
import { createSyncedSignal } from '../../ui/store-signal.ts';
import { BoardBottomChrome } from './BoardBottomChrome.tsx';
import type { AgentChangeDisplay, PairedSessionDisplay } from './BoardBottomChrome.tsx';
import { BoardTopChrome } from './BoardTopChrome.tsx';
import type { BoardLinkDisplay, BoardStatusDisplay, BoardTopChromeRefs } from './BoardTopChrome.tsx';

interface BoardHostCallbacks {
  initialEmptyText: string;
  initialStatus: BoardStatusDisplay;
  undoShortcut: string;
  hasLink: () => boolean;
  isPhoneLayout: () => boolean;
  onPresent: () => void;
  onLinkFolder: () => void;
  onUnlinkFolder: () => void;
  onBoardSettings: () => void;
  onDeleteBoard: () => void;
  onStartRename: () => void;
  onFinishRename: (shouldSave: boolean, newTitle: string) => void;
  onFit: () => void;
  onUndo: () => void;
  onGoToAgentChange: () => void;
  onDismissAgentChange: () => void;
  onDisconnectPairedSession: () => void;
  onNewBoard: () => void;
}

interface BoardHostState {
  title: string;
  boardVersion: string;
  editedAge: string;
  link: BoardLinkDisplay | null;
  status: BoardStatusDisplay;
  toolHint: string | null;
  emptyText: string;
  isCanvasHidden: boolean;
  isEmptyHidden: boolean;
  isEmptyBoardHintHidden: boolean;
  isTitleHidden: boolean;
  isRenaming: boolean;
  isToolbarDisabled: boolean;
  agentChange: AgentChangeDisplay;
  pairedSession: PairedSessionDisplay;
}

export interface MountedBoardHostView {
  host: HTMLDivElement;
  canvas: HTMLDivElement;
  viewport: HTMLDivElement;
  world: HTMLDivElement;
  svg: SVGSVGElement;
  glCanvas: HTMLCanvasElement;
  flowCanvas: HTMLCanvasElement;
  inspectPanel: HTMLElement;
  chrome: HTMLDivElement;
  boardIsland: HTMLDivElement;
  viewIsland: HTMLDivElement;
  boardMenuRoot: HTMLDivElement;
  mediaLayer: BoardMediaLayer;
  update: (patch: Partial<BoardHostState>) => void;
  readState: () => BoardHostState;
}

export function mountBoardHostView(
  callbacks: BoardHostCallbacks,
  mediaLayer: BoardMediaLayer,
): MountedBoardHostView {
  const host = document.adoptNode((<div class="boards-view" />) as HTMLDivElement);
  const state = createSyncedSignal<BoardHostState>({
    title: '',
    boardVersion: '',
    editedAge: '',
    link: null,
    status: callbacks.initialStatus,
    toolHint: null,
    emptyText: callbacks.initialEmptyText,
    isCanvasHidden: false,
    isEmptyHidden: true,
    isEmptyBoardHintHidden: true,
    isTitleHidden: false,
    isRenaming: false,
    isToolbarDisabled: true,
    agentChange: { isShown: false, text: '' },
    pairedSession: { isShown: false, isIdle: false, text: '', isDisconnectShown: false, disconnectLabel: 'Disconnect session' },
  });

  let canvasElement: HTMLDivElement | undefined;
  let viewportElement: HTMLDivElement | undefined;
  let worldElement: HTMLDivElement | undefined;
  let svgElement: SVGSVGElement | undefined;
  let glCanvasElement: HTMLCanvasElement | undefined;
  let flowCanvasElement: HTMLCanvasElement | undefined;
  let inspectPanelElement: HTMLElement | undefined;
  const topRefs: Partial<BoardTopChromeRefs> = {};

  mountIsland(
    host,
    () => {
      const current = () => state.read();
      return (
        <>
          <div
            ref={(element) => { canvasElement = element; }}
            class="wb-canvas"
            hidden={current().isCanvasHidden}
          >
            <div
              ref={(element) => { viewportElement = element; }}
              class="wb-viewport"
              role="application"
              aria-label="Whiteboard"
            >
              {mediaLayer.backdrop}
              <canvas
                ref={(element) => {
                  glCanvasElement = element;
                  element.setAttribute('aria-hidden', 'true');
                }}
                class="wb-gl"
              />
              <canvas
                ref={(element) => {
                  flowCanvasElement = element;
                  element.setAttribute('aria-hidden', 'true');
                }}
                class="wb-flow"
              />
              <div ref={(element) => { worldElement = element; }} class="wb-world">
                <svg ref={(element) => { svgElement = element; }} class="wb-svg" aria-hidden="true" />
                {mediaLayer.element}
              </div>
            </div>
            <div class="wb-empty-board" hidden={current().isEmptyBoardHintHidden}>
              <EmptyState
                title="This board is empty."
                variant="centered"
                text={(
                  <>
                    <span class="wb-empty-board-keys">Pick note (S) and click the board to place one, or ask a session to draw here.</span>
                    <span class="wb-empty-board-touch">Ask a session to draw here.</span>
                  </>
                )}
              />
            </div>
            <div class="wb-top">
              <BoardTopChrome
                title={current().title}
                boardVersion={current().boardVersion}
                editedAge={current().editedAge}
                link={current().link}
                status={current().status}
                toolHint={current().toolHint}
                isTitleHidden={current().isTitleHidden}
                isRenaming={current().isRenaming}
                isToolbarDisabled={current().isToolbarDisabled}
                undoShortcut={callbacks.undoShortcut}
                hasLink={callbacks.hasLink}
                isPhoneLayout={callbacks.isPhoneLayout}
                onPresent={callbacks.onPresent}
                onLinkFolder={callbacks.onLinkFolder}
                onUnlinkFolder={callbacks.onUnlinkFolder}
                onBoardSettings={callbacks.onBoardSettings}
                onDeleteBoard={callbacks.onDeleteBoard}
                onStartRename={callbacks.onStartRename}
                onFinishRename={callbacks.onFinishRename}
                onFit={callbacks.onFit}
                onUndo={callbacks.onUndo}
                onRefs={(refs) => Object.assign(topRefs, refs)}
              />
              <div class="wb-top-right">
                <aside ref={(element) => { inspectPanelElement = element; }} class="wb-inspect" />
              </div>
            </div>
            <BoardBottomChrome
              agentChange={current().agentChange}
              pairedSession={current().pairedSession}
              onGoToAgentChange={callbacks.onGoToAgentChange}
              onDismissAgentChange={callbacks.onDismissAgentChange}
              onDisconnectPairedSession={callbacks.onDisconnectPairedSession}
            />
          </div>
          <div class="wb-empty" hidden={current().isEmptyHidden}>
            <EmptyState
              text={<span>{current().emptyText}</span>}
              variant="boxed"
              actions={(
                <Button
                  variant="secondary"
                  label="new board"
                  action="new-board"
                  onClick={callbacks.onNewBoard}
                />
              )}
            />
          </div>
        </>
      );
    },
    { lifecycleHost: document.body },
  );

  if (
    !canvasElement || !viewportElement || !worldElement || !svgElement
    || !glCanvasElement || !flowCanvasElement || !inspectPanelElement
    || !topRefs.chrome || !topRefs.boardIsland || !topRefs.viewIsland || !topRefs.boardMenuRoot
  ) {
    throw new Error('BoardHostView failed to mount required whiteboard elements');
  }

  let latestState = state.read();

  return {
    host,
    canvas: canvasElement,
    viewport: viewportElement,
    world: worldElement,
    svg: svgElement,
    glCanvas: glCanvasElement,
    flowCanvas: flowCanvasElement,
    inspectPanel: inspectPanelElement,
    chrome: topRefs.chrome,
    boardIsland: topRefs.boardIsland,
    viewIsland: topRefs.viewIsland,
    boardMenuRoot: topRefs.boardMenuRoot,
    mediaLayer,
    update: (patch) => {
      latestState = { ...latestState, ...patch };
      state.update(latestState);
      flush();
    },
    readState: () => latestState,
  };
}
