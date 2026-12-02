import { flush } from 'solid-js';
import { observeHeaderHeight } from '../dom-helpers.ts';
import type { SessionRowRefs } from '../session-row.ts';
import { buildSessionRow, paintSessionRow, wrapSessionRow } from '../session-row.ts';
import type { SessionRow } from '../attention-core.ts';
import { countAttentionByKind, orderAttentionLine, orderRoster, sessionOrderOf } from '../attention-core.ts';
import { onSettingsPayloadChanged, settingsPayloadSnapshot } from '../state/collections/settings.ts';
import { wireBoardRowReorder } from './board-row-reorder.ts';
import { buildAttentionBanner, paintAttentionBanner, pressAttentionBanner, sendAttentionTileToRow } from '../attention-banner.ts';
import { buildAttentionLedger, paintAttentionLedger } from '../attention-ledger.ts';
import { groupRoster, pickNeighborOfRemoved } from '../focus-view/roster-groups-core.ts';
import { raceGroupOf } from '../arena/race-store.ts';
import { rosterGroupHeaderModel } from '../focus-view/focus-rail-core.ts';
import { showFirstRunChecklist } from '../onboarding/first-run-loader.ts';
import { quickAddSession, readSessionRows, requestSessionRemoval, undoPendingClose } from '../session-actions.ts';
import type { ActivityRenderKind } from '../session-card/activity.ts';
import { pulseActivityGlyph } from '../session-card/activity.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { sessionUIs } from '../session-card/card-registry.ts';
import { writeTextIfChanged } from '../status-paint.ts';
import { onLiveSessionTick, sessionElapsedText } from '../session-card/session-tick.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { mountBoardScreen } from './BoardScreen.tsx';
import type { BoardViewState } from './BoardScreen.tsx';

type BoardRow = SessionRow<SessionUi>;
type BoardRowNodes = { row: HTMLButtonElement; refs: SessionRowRefs; item: HTMLElement };

const projectPathOf = (row: BoardRow) => row.ui.path;

export function createBoardScreen({ onSelectSession, shownSessionId }: { onSelectSession?: (id: string) => void; shownSessionId?: () => string | null }) {
  const attentionEl = buildAttentionBanner({
    onJump: () => {
      pressAttentionBanner(attentionEl);
      const nextId = orderAttentionLine(currentOrderedRows(), null)[0]?.id;
      if (nextId) openAttentionSession(nextId);
    },
    rowFor: (id) => boardRowById.get(id)?.row,
  });

  const ledgerEl = buildAttentionLedger((id) => selectSession(id));

  let pendingLandingId: string | null = null;

  function openAttentionSession(id: string) {
    pendingLandingId = id;
    boardRowById.get(id)?.row.scrollIntoView({ block: 'nearest' });
    sendAttentionTileToRow(attentionEl, id, () => {
      if (pendingLandingId !== id) return;
      selectSession(id);
    });
  }

  function selectSession(id: string) {
    pendingLandingId = null;
    onSelectSession?.(id);
  }

  const view = createSyncedSignal<BoardViewState>({ groups: [], isFirstRun: false });
  const { screen, topBar, list: groupsEl, empty: emptyEl } = mountBoardScreen({
    state: view,
    attentionBanner: attentionEl,
    attentionLedger: ledgerEl,
    onAdd: quickAddSession,
  });

  const boardRowById = new Map<string, BoardRowNodes>();
  const groupKeyBySessionId = new Map<string, string>();
  let boardRowsInOrder: BoardRow[] = [];

  observeHeaderHeight(topBar);

  function buildRow(id: string): BoardRowNodes {
    const { row, refs } = buildSessionRow();
    row.dataset.id = id;
    row.addEventListener('click', () => selectSession(id));
    const { item } = wrapSessionRow(row, 'Remove session', () => requestSessionRemoval(id), () => undoPendingClose(id), 'li');
    return { row, refs, item };
  }

  function paintedRowItem(entry: BoardRow, attentionPosition: number | null): HTMLElement {
    const nodes = boardRowById.get(entry.id) ?? buildRow(entry.id);
    boardRowById.set(entry.id, nodes);
    const { ui, state, name } = entry;
    nodes.row.classList.toggle('focused', entry.id === shownSessionId?.());
    paintSessionRow(nodes.row, nodes.refs, { ui, state, name, mergeStatus: ui.card?.dataset.merge || '', attentionPosition });
    return nodes.item;
  }

  function currentOrderedRows() {
    return orderRoster(readSessionRows(), sessionOrderOf(settingsPayloadSnapshot()));
  }

  function sessionIdOfFocusedRow(): string | null {
    const focusedItem = document.activeElement?.closest('.session-row-item');
    if (!focusedItem || !groupsEl.contains(focusedItem)) return null;
    return focusedItem.querySelector<HTMLElement>('.session-row[data-id]')?.dataset.id ?? null;
  }

  function refresh() {
    const previousBoardOrder = boardRowsInOrder.map(({ id }) => id);
    const focusedRowId = sessionIdOfFocusedRow();
    const orderedRows = currentOrderedRows();
    const boardGroups = groupRoster(orderedRows, projectPathOf, raceGroupOf);
    boardRowsInOrder = boardGroups.groups.flatMap((group) => group.rows);
    groupKeyBySessionId.clear();
    for (const group of boardGroups.groups) for (const entry of group.rows) groupKeyBySessionId.set(entry.id, group.key);
    const attentionCounts = countAttentionByKind(orderedRows);
    const attentionLine = orderAttentionLine(orderedRows, null);
    const attentionPositionById = new Map(attentionLine.map(({ id }, index) => [id, index + 1]));
    paintAttentionBanner(attentionEl, attentionCounts, attentionLine);
    paintAttentionLedger(ledgerEl, orderedRows);

    const groups = boardGroups.groups.map((group) => ({
      header: rosterGroupHeaderModel(group),
      items: group.rows.map((entry) => paintedRowItem(entry, attentionPositionById.get(entry.id) ?? null)),
    }));
    const shownIds = new Set(boardRowsInOrder.map((entry) => entry.id));
    for (const id of [...boardRowById.keys()]) {
      if (!shownIds.has(id)) boardRowById.delete(id);
    }

    const isFirstRun = sessionUIs.size === 0;
    view.update(() => ({ groups, isFirstRun }));
    showFirstRunChecklist(emptyEl, isFirstRun);
    attentionEl.hidden = isFirstRun;
    if (!focusedRowId || shownIds.has(focusedRowId)) return;
    flush();
    const neighborId = pickNeighborOfRemoved(previousBoardOrder, focusedRowId, (id) => shownIds.has(id), boardRowsInOrder.map(({ id }) => id));
    if (neighborId) boardRowById.get(neighborId)?.row.focus();
  }

  wireBoardRowReorder(groupsEl, {
    rowsInBoardOrder: () => boardRowsInOrder,
    groupKeyOf: (row) => groupKeyBySessionId.get(row.id) ?? '',
    itemFor: (sessionId) => boardRowById.get(sessionId)?.item,
    repaint: refresh,
  });

  function renderActivity(ui: SessionUi, kind: ActivityRenderKind) {
    const id = ui.card?.dataset.id;
    const nodes = id ? boardRowById.get(id) : undefined;
    if (!nodes) return;
    if (kind === 'flag') {
      nodes.row.dataset.activity = ui._activity || '';
      return;
    }
    pulseActivityGlyph(nodes.refs.glyph);
  }

  onLiveSessionTick((id, ui) => {
    const nodes = boardRowById.get(id);
    if (nodes) writeTextIfChanged(nodes.refs.elapsed, sessionElapsedText(ui));
  });

  onSettingsPayloadChanged(() => {
    if (screen.isConnected) refresh();
  });

  return {
    el: screen,
    topBarEl: topBar,
    refresh,
    renderActivity,
  };
}
