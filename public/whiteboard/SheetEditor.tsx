import type { ColumnRegular, DataType } from '@revolist/revogrid';
import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { BoxMedia } from '#shared/contracts/whiteboard.ts';
import { parseSheetText, serializeEditedSheet, sheetDelimiterOfMime } from '#shared/sheet-csv-core.ts';
import type { ParsedSheet } from '#shared/sheet-csv-core.ts';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { mountMediaViewerHeader } from './MediaViewerHeader.tsx';
import {
  columnsOf,
  editedRowsOf,
  gridRowsOf,
  gridThemeForBackground,
  isSavingPhase,
  phaseAfterCloseWarning,
  phaseAfterEdit,
  phaseAfterSaveEnd,
  phaseAfterSaveStart,
  saveControlStateOf,
  SHEET_GONE_TEXT,
  SHEET_UNREAD_TEXT,
  sheetReadOnlyTextOf,
  sheetSaveFailureTextOf,
  shouldDiscardAndClose,
  shouldFlushOnExternalClose,
  UNSAVED_CLOSE_TEXT,
  UNSAVED_TEXT,
  workbookSheetNamesOf,
} from './sheet-editor-core.ts';
import type { SheetEditorPhase, SheetSaveOutcome } from './sheet-editor-core.ts';

interface SheetPaneHost {
  panel: HTMLElement;
  titleId: string;
  close: () => void;
  isClosed: () => boolean;
  onExternalClose: (handler: () => void) => void;
}

interface SheetSource {
  title: string;
  media: () => BoxMedia | null;
  readText: (media: BoxMedia, sheetIndex: number) => Promise<string | null>;
  unsaveableText: () => string | null;
  save: (sheetText: string, loadedAsset: string) => Promise<SheetSaveOutcome>;
}

type SheetGridElement = HTMLElement & {
  source: DataType[];
  columns: ColumnRegular[];
  readonly: boolean;
  range: boolean;
  resize: boolean;
  filter: boolean;
  theme: string;
  hideAttribution: boolean;
  getSource: () => Promise<DataType[]>;
};

interface SheetTabsState {
  sheets: readonly string[];
  activeIndex: number;
}

type SyncedTabsState = ReturnType<typeof createSyncedSignal<SheetTabsState>>;

interface SheetEditorBodyProps {
  tabs: SyncedTabsState;
  onSelectSheet: (sheetIndex: number) => void;
  bodyRef: (element: HTMLDivElement) => void;
}

function gridThemeFor(styleSource: Element): string {
  const resolvedSource = styleSource.isConnected ? styleSource : document.body;
  return gridThemeForBackground(getComputedStyle(resolvedSource).backgroundColor);
}

async function createSheetGrid(parsed: ParsedSheet, isReadOnly: boolean, styleSource: Element): Promise<SheetGridElement> {
  const { defineCustomElements } = await import('@revolist/revogrid/loader');
  defineCustomElements();
  const grid = document.createElement('revo-grid') as SheetGridElement;
  grid.classList.add('wb-sheet-grid');
  Object.assign(grid, {
    theme: gridThemeFor(styleSource),
    range: true,
    resize: true,
    filter: true,
    readonly: isReadOnly,
    hideAttribution: true,
    columns: columnsOf(parsed),
    source: gridRowsOf(parsed),
  });
  return grid;
}

function SheetEditorBody(props: SheetEditorBodyProps): JSX.Element {
  const current = () => props.tabs.read();
  return (
    <>
      <div class="wb-sheet-editor-tabs" role="tablist" hidden={current().sheets.length === 0}>
        <For each={current().sheets}>
          {(sheetName, sheetIndex) => (
            <Pressable
              class="header-tab"
              role="tab"
              text={sheetName}
              aria-selected={current().activeIndex === sheetIndex() ? 'true' : 'false'}
              onClick={() => props.onSelectSheet(sheetIndex())}
            />
          )}
        </For>
      </div>
      <div class="wb-sheet-editor-body" ref={props.bodyRef} />
    </>
  );
}

export function openSheetEditor(source: SheetSource, pane: SheetPaneHost): void {
  const { panel, titleId, close } = pane;
  const header = mountMediaViewerHeader(panel, titleId, { onDownload: () => {}, onSave: () => { void save(); }, onClose: requestClose });
  header.showTitle(source.title);

  const initialMedia = source.media();
  const tabsState = createSyncedSignal<SheetTabsState>({ sheets: workbookSheetNamesOf(initialMedia), activeIndex: 0 });
  let bodyElement: HTMLDivElement | undefined;
  let loaded: { parsed: ParsedSheet; asset: string; grid: SheetGridElement } | null = null;
  let latestSheetIndex = 0;
  let unsavedEditCount = 0;
  let phase: SheetEditorPhase = 'idle';

  const refreshSaveButton = () => {
    header.showSave(saveControlStateOf({ media: source.media(), phase, unsavedEditCount, unsaveableText: source.unsaveableText() }));
  };

  const restorePanelFocus = () => {
    if (panel.isConnected && !panel.contains(document.activeElement)) panel.focus();
  };

  function requestClose(): void {
    if (shouldDiscardAndClose(unsavedEditCount, phase)) {
      close();
      return;
    }
    phase = phaseAfterCloseWarning(phase);
    header.showStatus(UNSAVED_CLOSE_TEXT);
  }

  function closeCellEditOrDialog(): void {
    const openCellEditor = loaded?.grid.querySelector('revogr-edit');
    if (!openCellEditor) {
      requestClose();
      return;
    }
    openCellEditor.dispatchEvent(new CustomEvent('closeedit', { bubbles: true, detail: false }));
    restorePanelFocus();
    requestAnimationFrame(restorePanelFocus);
  }

  const save = async () => {
    if (!loaded || isSavingPhase(phase) || unsavedEditCount === 0) return;
    const savedEditCount = unsavedEditCount;
    const target = loaded;
    phase = phaseAfterSaveStart(phase);
    refreshSaveButton();
    restorePanelFocus();
    let outcome: SheetSaveOutcome | null = null;
    let sheetText = '';
    try {
      const gridRows = await target.grid.getSource();
      sheetText = serializeEditedSheet(target.parsed, editedRowsOf(target.parsed, gridRows));
      outcome = await source.save(sheetText, target.asset);
    } finally {
      if (!outcome?.ok) {
        phase = phaseAfterSaveEnd(phase, unsavedEditCount);
      }
    }
    if (!outcome.ok) {
      header.showStatus(sheetSaveFailureTextOf(outcome));
      refreshSaveButton();
      restorePanelFocus();
      return;
    }
    loaded = { ...target, parsed: parseSheetText(sheetText, target.parsed.delimiter), asset: outcome.asset };
    unsavedEditCount = Math.max(0, unsavedEditCount - savedEditCount);
    phase = phaseAfterSaveEnd(phase, unsavedEditCount);
    header.showStatus(unsavedEditCount === 0 ? 'Saved' : UNSAVED_TEXT);
    refreshSaveButton();
    restorePanelFocus();
  };

  async function showSheet(media: BoxMedia, sheetIndex: number): Promise<void> {
    latestSheetIndex = sheetIndex;
    const sheetText = await source.readText(media, sheetIndex);
    if (latestSheetIndex !== sheetIndex || pane.isClosed()) return;
    if (sheetText === null) {
      header.showStatus(SHEET_UNREAD_TEXT);
      return;
    }
    const parsed = parseSheetText(sheetText, sheetDelimiterOfMime(media.mime));
    const readOnlyText = sheetReadOnlyTextOf(media, source.unsaveableText());
    const grid = await createSheetGrid(parsed, readOnlyText !== null, panel);
    if (latestSheetIndex !== sheetIndex || pane.isClosed()) return;
    grid.addEventListener('afteredit', () => {
      unsavedEditCount += 1;
      phase = phaseAfterEdit(phase);
      header.showStatus(UNSAVED_TEXT);
      refreshSaveButton();
      restorePanelFocus();
    });
    bodyElement?.replaceChildren(grid);
    loaded = { parsed, asset: media.asset, grid };
    header.showStatus(readOnlyText ?? '');
  }

  const selectWorkbookSheet = (sheetIndex: number) => {
    if (!initialMedia) return;
    tabsState.update((previous) => ({ ...previous, activeIndex: sheetIndex }));
    void showSheet(initialMedia, sheetIndex);
  };

  const disposeBody = mountIsland(
    panel,
    () => (
      <SheetEditorBody
        tabs={tabsState}
        onSelectSheet={selectWorkbookSheet}
        bodyRef={(element) => { bodyElement = element; }}
      />
    ),
    { lifecycleHost: document.body },
  );

  pane.onExternalClose(() => {
    disposeBody();
    if (!loaded || !shouldFlushOnExternalClose(true, phase, unsavedEditCount, source.unsaveableText())) return;
    const sheetText = serializeEditedSheet(loaded.parsed, editedRowsOf(loaded.parsed, loaded.grid.source));
    void source.save(sheetText, loaded.asset);
  });

  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || document.fullscreenElement === panel) return;
    event.preventDefault();
    closeCellEditOrDialog();
  });

  refreshSaveButton();
  requestAnimationFrame(() => panel.focus());
  if (!initialMedia) {
    header.showStatus(SHEET_GONE_TEXT);
    return;
  }
  void showSheet(initialMedia, 0);
}

export type { SheetSaveOutcome };
