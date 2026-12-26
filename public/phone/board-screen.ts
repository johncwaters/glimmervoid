import { flush } from 'solid-js';
import type { SessionRowView } from '../SessionRow.tsx';
import { countAttentionByKind, orderAttentionLine } from '../attention-core.ts';
import { isRowPressable, remoteRowViewOf } from '../machines/machines-core.ts';
import { addSessionToGroup, createMachinesGroupView, isHomeRow } from '../machines/machines-view.ts';
import { lastViewedMachineRowId, openMachineRow, removeRow } from '../machines/machine-sessions.ts';
import { rowIdOfSession } from '../machines/alerted-session.ts';
import type { HomeRosterRow } from '../machines/machines-view.ts';
import { onMachinesApplied } from '../state/collections/machines.ts';
import { onSettingsPayloadChanged } from '../state/collections/settings.ts';
import { wireBoardRowReorder } from './board-row-reorder.ts';
import { buildAttentionBanner, paintAttentionBanner, pressAttentionBanner, sendAttentionTileToRow } from '../focus-view/AttentionBanner.tsx';
import { pickNeighborOfRemoved } from '../focus-view/roster-groups-core.ts';
import { memberPaneNamed, rosterGroupHeaderModel } from '../focus-view/focus-rail-core.ts';
import { boardRowOf, rosterModel, splitMembersOf } from '../focus-view/focus-view.ts';
import type { RosterSplits } from '../focus-view/focus-view.ts';
import { beginPendingBoardDelete, boardSummariesOf, onBoardListChanged, undoPendingBoardDelete } from '../whiteboard/board-store.ts';
import { openBoardForSession } from '../whiteboard/board-chips.ts';
import { showFirstRunChecklist } from '../onboarding/first-run-loader.ts';
import { undoPendingClose } from '../session-actions.ts';
import type { ActivityRenderKind } from '../session-card/activity.ts';
import { pulseActivityGlyph } from '../session-card/activity.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { writeTextIfChanged } from '../status-paint.ts';
import { onLiveSessionTick, sessionElapsedText } from '../session-card/session-tick.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { mountBoardScreen } from './BoardScreen.tsx';
import type { BoardViewState } from './BoardScreen.tsx';

type BoardRowNodes = { row?: HTMLButtonElement; item?: HTMLElement };

function memberOfPress(event: MouseEvent) {
  const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-member]') : null;
  return { pane: memberPaneNamed(target?.dataset.member), memberId: target?.dataset.memberId ?? null };
}

function rowViewOf(entry: HomeRosterRow, isOwned: boolean, isFocused: boolean, attentionPosition: number | null, splits: RosterSplits, boardTitleById: ReadonlyMap<string, string>): SessionRowView {
  const { id, ui, state, name } = entry;
  const members = splitMembersOf(id, splits, boardTitleById);
  const isSplit = members.board !== null || members.shell !== null;
  return {
    variant: 'session',
    key: `session:${id}`,
    source: { variant: 'session', sessionId: id, ui, state, name: name ?? '', mergeStatus: ui.card?.dataset.merge || '', attentionPosition },
    isOwned,
    isFocused,
    rail: null,
    split: isSplit ? { ...members, activePane: null } : null,
  };
}

function removeBoardScreenRow(rowView: SessionRowView): void {
  if (rowView.variant === 'board') beginPendingBoardDelete(rowView.boardId);
  if (rowView.variant === 'session') removeRow(rowView.source.sessionId);
}

function isRowListed(shownIds: ReadonlySet<string>, rowId: string): boolean {
  return [...shownIds].some((id) => rowIdOfSession(id) === rowIdOfSession(rowId));
}

export function createBoardScreen({ onSelectSession, shownSessionId }: { onSelectSession?: (id: string) => void; shownSessionId?: () => string | null }) {
  const attentionEl = buildAttentionBanner({
    onJump: () => {
      pressAttentionBanner(attentionEl);
      const nextId = orderAttentionLine(rosterModel().rowsInSavedOrder, null)[0]?.id;
      if (nextId) openAttentionSession(nextId);
    },
    rowFor: (id) => boardRowById.get(id)?.row,
  });

  let pendingLandingId: string | null = null;

  function openAttentionSession(id: string) {
    pendingLandingId = id;
    boardRowById.get(id)?.row?.scrollIntoView({ block: 'nearest' });
    sendAttentionTileToRow(attentionEl, id, () => {
      if (pendingLandingId !== id) return;
      selectSession(id);
    });
  }

  function selectSession(id: string) {
    pendingLandingId = null;
    if (!openMachineRow(id)) onSelectSession?.(id);
  }

  const machinesView = createMachinesGroupView();
  const view = createSyncedSignal<BoardViewState>({ groups: [], isFirstRun: false });
  const { screen, topBar, list: groupsEl, empty: emptyEl } = mountBoardScreen({
    state: view,
    readMachines: machinesView.read,
    attentionBanner: attentionEl,
    onAdd: addSessionToGroup,
    rows: {
      onPress: pressRow,
      onRemove: removeBoardScreenRow,
      onRemoveRemote: removeRow,
      onUndoRemove: (rowView) => {
        if (rowView.variant === 'board') undoPendingBoardDelete(rowView.boardId);
        if (rowView.variant === 'session') undoPendingClose(rowView.source.sessionId);
      },
      onRowMounted: (sessionId, row) => { boardRowById.set(sessionId, { ...boardRowById.get(sessionId), row }); },
      onItemMounted: (sessionId, item) => { boardRowById.set(sessionId, { ...boardRowById.get(sessionId), item }); },
      onPressRemote: selectSession,
    },
  });

  const boardRowById = new Map<string, BoardRowNodes>();
  const groupKeyBySessionId = new Map<string, string>();
  let boardRowsInOrder: HomeRosterRow[] = [];

  function pressRow(rowView: SessionRowView, event: MouseEvent) {
    if (rowView.variant === 'board') {
      openBoardForSession(rowView.boardId, null);
      return;
    }
    if (rowView.variant !== 'session') return;
    const { pane, memberId } = memberOfPress(event);
    if (pane === 'board' && memberId) {
      openBoardForSession(memberId, rowView.source.sessionId);
      return;
    }
    selectSession(pane === 'shell' && memberId ? memberId : rowView.source.sessionId);
  }

  function sessionIdOfFocusedRow(): string | null {
    const focusedItem = document.activeElement?.closest('.session-row-item');
    if (!focusedItem || !groupsEl.contains(focusedItem)) return null;
    return focusedItem.querySelector<HTMLElement>('.session-row[data-id]')?.dataset.id ?? null;
  }

  function refresh() {
    const previousBoardOrder = boardRowsInOrder.map(({ id }) => id);
    const focusedRowId = sessionIdOfFocusedRow();
    const roster = rosterModel();
    const orderedRows = roster.rowsInSavedOrder.filter(isHomeRow);
    const boardGroups = roster.groups;
    const boardTitleById = new Map(boardSummariesOf().map((board) => [board.id, board.title]));
    boardRowsInOrder = boardGroups.groups.flatMap((group) => group.rows.filter(isHomeRow));
    groupKeyBySessionId.clear();
    for (const group of boardGroups.groups) for (const entry of group.rows) groupKeyBySessionId.set(entry.id, group.key);
    machinesView.refresh();
    const attentionLine = orderAttentionLine(roster.rowsInSavedOrder, null);
    const attentionPositionById = new Map(attentionLine.map(({ id }, index) => [id, index + 1]));
    paintAttentionBanner(attentionEl, countAttentionByKind(roster.rowsInSavedOrder), attentionLine);

    const groups = boardGroups.groups.map((group) => ({
      header: rosterGroupHeaderModel(group),
      items: group.rows.map((entry) => (isHomeRow(entry)
        ? rowViewOf(entry, roster.isOwnedRow(entry), entry.id === shownSessionId?.() && lastViewedMachineRowId() === null, attentionPositionById.get(entry.id) ?? null, roster, boardTitleById)
        : remoteRowViewOf(entry, roster.isOwnedRow(entry), entry.id === lastViewedMachineRowId()))),
      boards: roster.boardsOfProject.get(group.key)?.active.map((board) => boardRowOf(board, false)) ?? [],
      archivedBoards: roster.boardsOfProject.get(group.key)?.archived.map((board) => boardRowOf(board, false)) ?? [],
    }));
    const shownIds = new Set(boardGroups.groups.flatMap((group) => group.rows.filter((row) => isHomeRow(row) || isRowPressable(row.mark)).map(({ id }) => id)));
    for (const id of [...boardRowById.keys()]) {
      if (!shownIds.has(id)) boardRowById.delete(id);
    }

    const isFirstRun = orderedRows.length === 0 && !machinesView.hasMachines();
    view.update(() => ({ groups, isFirstRun }));
    showFirstRunChecklist(emptyEl, isFirstRun);
    attentionEl.hidden = isFirstRun;
    if (!focusedRowId || isRowListed(shownIds, focusedRowId)) return;
    flush();
    const neighborId = pickNeighborOfRemoved(previousBoardOrder, focusedRowId, (id) => shownIds.has(id), boardRowsInOrder.map(({ id }) => id));
    if (neighborId) boardRowById.get(neighborId)?.row?.focus();
  }

  wireBoardRowReorder(groupsEl, {
    rowsInBoardOrder: () => boardRowsInOrder,
    groupKeyOf: (row) => groupKeyBySessionId.get(row.id) ?? '',
    listedIds: groupKeyBySessionId,
    itemFor: (sessionId) => boardRowById.get(sessionId)?.item,
    repaint: refresh,
  });

  function renderActivity(ui: SessionUi, kind: ActivityRenderKind) {
    const id = ui.card?.dataset.id;
    const nodes = id ? boardRowById.get(id) : undefined;
    if (!nodes?.row) return;
    if (kind === 'flag') {
      nodes.row.dataset.activity = ui._activity || '';
      return;
    }
    pulseActivityGlyph(nodes.row.querySelector<HTMLElement>('.session-row-glyph') ?? undefined);
  }

  onLiveSessionTick((id, ui) => {
    const elapsed = boardRowById.get(id)?.row?.querySelector<HTMLElement>('.session-row-elapsed');
    if (elapsed) writeTextIfChanged(elapsed, sessionElapsedText(ui));
  });

  onSettingsPayloadChanged(() => {
    if (screen.isConnected) refresh();
  });

  onMachinesApplied(() => {
    if (screen.isConnected) refresh();
  });

  onBoardListChanged(() => {
    if (screen.isConnected) refresh();
  });

  return {
    el: screen,
    topBarEl: topBar,
    refresh,
    renderActivity,
  };
}
