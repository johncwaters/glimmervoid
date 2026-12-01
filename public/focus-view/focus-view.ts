import { borrowCard, getBorrowedCardId, releaseCard } from '../card-host.ts';
import { wireColumnResizer } from '../column-resizer.ts';
import { adoptElement, el, releaseElement } from '../dom-helpers.ts';
import { renderStatusLegend } from '../status-legend.ts';
import { showFirstRunChecklist } from '../onboarding/first-run-loader.ts';
import { getRestorableSessionId, isSessionShown, quickAddSession, readSessionRows, requestSessionOpen, requestSessionRemoval, selectSession, undoPendingClose } from '../session-actions.ts';
import { markSessionSeen } from '../session-card/lifecycle.ts';
import type { ActivityRenderKind } from '../session-card/activity.ts';
import { addActivityRenderer, pulseActivityGlyph } from '../session-card/activity.ts';
import { buildNextAttentionKeys, setKeyClaimTest, SHORTCUT_PLATFORM } from '../shortcuts.ts';
import { railAriaKeyShortcuts } from '../shortcuts-core.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { sessionIdOf, sessionName, sessionUIs } from '../session-card/card-registry.ts';
import { queryCardPart } from '../session-card/card-dom.ts';
import { writeAttributeIfChanged, writeDataIfChanged, writeHiddenIfChanged, writeTextIfChanged } from '../status-paint.ts';
import { onLiveSessionTick, sessionElapsedText } from '../session-card/session-tick.ts';
import { setTerminalActiveViewer } from '../session-card/terminal.ts';
import { SHELL_AGENT_ID } from '../session-card/agent-core.ts';
import { getRailFoldedProjectKeys, getRailWidth, getSplitBoardBySession, getSplitShellBySession, isRailStatusKeyOpen, setRailFoldedProjectKeys, setRailStatusKeyOpen, setRailWidth, setSplitBoardBySession, setSplitShellBySession } from '../ui-prefs.ts';
import { uiState } from '../ui-state-core.ts';
import type { AttentionTile, SessionRow } from '../attention-core.ts';
import { canDropRow, countAttentionByKind, dropAnchorId, orderAttentionLine, orderRoster, pickAdjacent, sessionOrderAfterDrop, sessionOrderOf } from '../attention-core.ts';
import type { ProjectBoards, SplitBoardBySession } from './roster-groups-core.ts';
import { boardsByProject, closeSplit, connectionKeysOf, groupRoster, liveShellSplits, liveSplits, openBoardSplit, openSplit, splitNewConnections, splitsOfBoards, visibleOrder, withBoardProjects } from './roster-groups-core.ts';
import { raceGroupOf, subscribeRaces } from '../arena/race-store.ts';
import type { FocusRailGroup } from './focus-rail-core.ts';
import { arrowStep, decideRowDrop, dropSideOf, foldPressedGroupKey, foldedKeysAfterToggle, memberPaneNamed, railItemsOf, rosterGroupHeaderModel } from './focus-rail-core.ts';
import { flush } from 'solid-js';
import { mountFocusRail } from './FocusRail.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { buildAttentionBanner, buildAttentionLedger, paintAttentionBanner, paintAttentionLedger, pressAttentionBanner, sendAttentionTileToRow, tetherAttentionTile } from '../attention-banner.ts';
import { buildSessionRow, paintBoardRow, paintSessionRow, paintSessionRowSplit, wrapSessionRow } from '../session-row.ts';
import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import updateSettingsAction from '../state/actions/update-settings.ts';
import { onSettingsPayloadChanged, patchSettingsPayload, settingsPayloadSnapshot } from '../state/collections/settings.ts';
import type { BoardSummary } from '#shared/contracts/whiteboard.ts';
import { isCodeMapBoardTitle } from '#shared/contracts/control/board-session-messages.ts';
import { beginPendingBoardDelete, boardSummariesOf, boardsConnectedTo, connectSessionToBoard, detachBoardFromSession, isBoardDeleting, onBoardListChanged, pendingBoardDeleteStartedAt, requestBoardFocus, takeOpenBoardRequest, undoPendingBoardDelete } from '../whiteboard/board-store.ts';
import { markAgentChangeShown, onAgentChange, unshownAgentChangeOf } from '../whiteboard/board-tile-store.ts';
import { button } from '../ui/button.ts';
import type { Pane } from '#shared/contracts/focus-layout.ts';
import type { PaneLayout } from './PaneLayout.tsx';
import { createPaneLayout } from './PaneLayout.tsx';
import { registerSessionPages } from '../session-pages/pages.ts';
import type { SessionPageHost } from '../page-registry.ts';
import { isStudioSession, openStudioTab } from '../board-session/studio-target.ts';
import { closeSessionPage, createSessionPageButtons, openSessionPage, releaseSessionPageHost, setSessionPageHost } from '../page-registry.ts';

type RosterRow = SessionRow<SessionUi, string | null>;

type BoardsViewModule = typeof import('../whiteboard/boards-view.ts');

const projectPathOf = (row: RosterRow) => row.ui.path;

type FocusPill = ReturnType<typeof buildPill>;

type BoardRow = ReturnType<typeof buildBoardRow>;

const BOARD_ROW_MIME = 'application/x-glimmervoid-board-row';
const SESSION_ROW_MIME = 'application/x-glimmervoid-session-row';

interface PlacedRailGroup {
  header: ReturnType<typeof rosterGroupHeaderModel>;
  sessionNodes: HTMLElement[];
  boardNodes: { active: HTMLElement[]; archived: HTMLElement[] };
}

const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');

let railEl: HTMLElement | null = null;
let railHeadEl: HTMLElement | null = null;
let railLedgerEl: HTMLElement | null = null;
let centerEl: HTMLElement | null = null;
let cardSlotEl: HTMLElement | null = null;
let paneLayout: PaneLayout | null = null;
let pageButtons: ReturnType<typeof createSessionPageButtons> | null = null;
let showBoardChangeButton: HTMLButtonElement | null = null;
let boardsViewLoad: Promise<BoardsViewModule> | null = null;
let loadedBoardsView: BoardsViewModule | null = null;
let shownBoardKey: string | null = null;
let shownPanesKey: string | null = null;
let centeredBoardId: string | null = null;
let splitBoardBySession: SplitBoardBySession = getSplitBoardBySession();
let splitShellBySession: SplitBoardBySession = getSplitShellBySession();
let knownConnectionKeys: ReadonlySet<string> | null = null;
let activePane: Pane = 'terminal';
let placedRailGroups: PlacedRailGroup[] = [];
let pressedPane: Pane = 'terminal';
const railGroups = createSyncedSignal<readonly FocusRailGroup<HTMLElement>[]>([]);
const isUnsplitOver = createSyncedSignal(false);
let unsplitAfterRow: HTMLElement | null = null;
const boardRowById = new Map<string, BoardRow>();
let emptyEl: HTMLElement | null = null;
let emptyTitleEl: HTMLElement | null = null;
let emptyDescEl: HTMLElement | null = null;

let active = false;
let isAttentionJumpActivating = false;
let attentionJumpTargetId: string | null = null;
const mergeStatusById = new Map<string, string>();
const pillById = new Map<string, FocusPill>();

let railTabStopId: string | null = null;
let lastRailOrder: string[] = [];
let draggedSessionId: string | null = null;
let rosterRowById = new Map<string, RosterRow>();
let rosterGroupKeyBySessionId = new Map<string, string>();

const foldedProjectKeys = new Set(getRailFoldedProjectKeys());
function railVisibleIds() { return visibleOrder(groupsOf(orderedSessions()), foldedProjectKeys, getFocusedSessionId()); }

const FOLD_MOTION_MS = 300;
let foldMotionTimer: ReturnType<typeof setTimeout> | undefined;

function markFoldMotion() {
  if (!railEl) return;
  railEl.dataset.foldMotion = 'true';
  clearTimeout(foldMotionTimer);
  foldMotionTimer = setTimeout(() => { if (railEl) delete railEl.dataset.foldMotion; }, FOLD_MOTION_MS);
}

function toggleProjectFold(projectKey: string) {
  markFoldMotion();
  const nextKeys = foldedKeysAfterToggle(getRailFoldedProjectKeys(), projectKey, foldedProjectKeys.has(projectKey));
  foldedProjectKeys.clear();
  for (const key of nextKeys) foldedProjectKeys.add(key);
  setRailFoldedProjectKeys(nextKeys);
  const visibleIds = railVisibleIds();
  if (railTabStopId && !visibleIds.includes(railTabStopId)) setRailTabStop(visibleIds[0] ?? null);
  refreshFocusRoster();
}

function setRailTabStop(id: string | null) {
  const prev = railTabStopId;
  railTabStopId = id || null;
  if (prev && prev !== railTabStopId) {
    const p = pillById.get(prev);
    if (p) { p.tabIndex = -1; p.setAttribute('aria-selected', 'false'); }
  }
  if (railTabStopId) {
    const n = pillById.get(railTabStopId);
    if (n) { n.tabIndex = 0; n.setAttribute('aria-selected', 'true'); }
  }
}

function groupsOf(order: RosterRow[]) {
  return groupRoster(order, projectPathOf, raceGroupOf);
}

function publishRail() {
  railGroups.update(placedRailGroups.map(({ header, sessionNodes, boardNodes }) => ({
    ...header,
    items: railItemsOf(sessionNodes, boardNodes.active, boardNodes.archived.length > 0, unsplitAfterRow),
    archivedNodes: boardNodes.archived,
  })));
  flush();
}

export function isFocusActive() { return active; }

export function getFocusedSessionId() { return uiState.snapshot().focusedSessionId; }

export function mountFocusView({ rail, center, resizer }: { rail: HTMLElement | null; center: HTMLElement | null; resizer: HTMLElement | null }) {
  railEl = rail;
  centerEl = center;
  if (!railEl || !centerEl) return;
  const mountedRail = railEl;
  const mountedCenter = centerEl;
  wireRailResizer(resizer);

  mountedRail.removeAttribute('role');
  mountedRail.removeAttribute('aria-label');
  mountedRail.setAttribute('aria-keyshortcuts', railAriaKeyShortcuts(SHORTCUT_PLATFORM));

  railHeadEl = buildAttentionBanner({
    onJump: focusNextAttention,
    rowFor: pillOfSession,
  }, buildNextAttentionKeys());

  railLedgerEl = buildAttentionLedger(focusSession);
  mountFocusRail(mountedRail, {
    head: railHeadEl,
    ledger: railLedgerEl,
    statusLegend: renderStatusLegend(),
    isStatusKeyInitiallyOpen: isRailStatusKeyOpen(),
    events: {
      onAdd: quickAddSession,
      onStatusKeyToggle: setRailStatusKeyOpen,
      onMouseDown: (event) => { pressedPane = memberPaneOf(event.target); },
      onPointerOver: (event) => tetherRowOf(event.target, event.relatedTarget, true),
      onPointerOut: (event) => tetherRowOf(event.target, event.relatedTarget, false),
      onDragStart: onRowDragStart,
      onDragEnd: onRowDragEnd,
      onDragOver: onRowDragOver,
      onDragLeave: onRowDragLeave,
      onDrop: onRowDrop,
    },
  }, railGroups.read, isUnsplitOver.read);

  emptyEl = el('div', 'focus-empty');
  emptyEl.innerHTML = '<p class="focus-empty-title"></p>'
    + '<p class="focus-empty-desc"></p>';
  emptyTitleEl = emptyEl.querySelector<HTMLElement>('.focus-empty-title');
  emptyDescEl = emptyEl.querySelector<HTMLElement>('.focus-empty-desc');

  paneLayout = createPaneLayout();
  cardSlotEl = paneLayout.windowOf('terminal').body;
  paneLayout.windowOf('board').body.tabIndex = -1;
  paneLayout.onPaneDrag(paintUnsplitSlot);
  paneLayout.acceptOutsideDrops({ paneOfDrag: shellPaneOfDrag, onDrop: dropDraggedShellOnFocused });
  registerSessionPages();
  pageButtons = createSessionPageButtons({ style: 'header' });
  showBoardChangeButton = button({ variant: 'secondary', size: 'small', textCase: 'sentence', label: 'Show me', action: 'show-board-change', onClick: () => showFocusedBoardChange() });
  showBoardChangeButton.classList.add('focus-show-board-change');
  showBoardChangeButton.setAttribute('aria-keyshortcuts', SHORTCUT_PLATFORM === 'mac' ? 'Meta+B' : 'Alt+B');
  paneLayout.windowOf('terminal').trailSlot.append(showBoardChangeButton, pageButtons.element);
  paintShowBoardChangeButton();
  mountedCenter.append(emptyEl, paneLayout.element);
  mountedCenter.addEventListener('focusin', onCenterFocusIn);
  subscribeRaces(() => {
    if (active) refreshFocusRoster();
  });
  onBoardListChanged(() => {
    if (!active) return;
    const wasBoardCentered = centeredBoardId !== null;
    refreshFocusRoster();
    if (wasBoardCentered && centeredBoardId === null) restoreFocusedSession();
  });

  mountedRail.addEventListener('click', onRailClick);
  mountedRail.addEventListener('keydown', onRailKeydown);
  mountedRail.addEventListener('dragover', onRailDragOver);
  mountedRail.addEventListener('drop', onRailDrop);
}

function noteBoardConnections() {
  const summaries = boardSummariesOf();
  const splitsOfExistingBoards = splitsOfBoards(splitBoardBySession, summaries);
  saveSplits(knownConnectionKeys ? splitNewConnections(splitsOfExistingBoards, summaries, knownConnectionKeys, isLiveSession) : splitsOfExistingBoards);
  knownConnectionKeys = connectionKeysOf(summaries);
}
onBoardListChanged(noteBoardConnections);

function isLiveSession(sessionId: string) {
  return sessionUIs.has(sessionId);
}

function saveSplits(nextSplits: SplitBoardBySession) {
  if (nextSplits === splitBoardBySession) return;
  splitBoardBySession = nextSplits;
  setSplitBoardBySession(nextSplits);
}

function currentLiveSplits() {
  return liveSplits(splitBoardBySession, boardSummariesOf(), isLiveSession);
}

function splitBoardIdOf(sessionId: string | null): string | null {
  if (!sessionId) return null;
  return currentLiveSplits()[sessionId] ?? null;
}

function isShellSession(sessionId: string) {
  return sessionUIs.get(sessionId)?.agent === SHELL_AGENT_ID;
}

function saveShellSplits(nextSplits: SplitBoardBySession) {
  if (nextSplits === splitShellBySession) return;
  splitShellBySession = nextSplits;
  setSplitShellBySession(nextSplits);
}

function currentShellSplits() {
  return liveShellSplits(splitShellBySession, isSessionShown);
}

function splitShellIdOf(sessionId: string | null): string | null {
  if (!sessionId) return null;
  return currentShellSplits()[sessionId] ?? null;
}

function hostSessionOfShell(shellId: string): string | null {
  return Object.entries(currentShellSplits()).find(([, splitShellId]) => splitShellId === shellId)?.[0] ?? null;
}

function canAttachShell(shellId: string | null, hostId: string | null): shellId is string {
  if (!shellId || !hostId || shellId === hostId) return false;
  if (currentLiveSplits()[shellId]) return false;
  return isShellSession(shellId) && !isShellSession(hostId) && isSessionShown(shellId) && isSessionShown(hostId);
}

function attachShell(hostId: string, shellId: string) {
  saveShellSplits(openSplit(closeSplit(splitShellBySession, shellId), hostId, shellId));
}

function detachShell(hostId: string) {
  saveShellSplits(closeSplit(splitShellBySession, hostId));
}

function onCenterFocusIn(event: FocusEvent) {
  const pane = event.target instanceof Element ? event.target.closest<HTMLElement>('.pane-group')?.dataset.pane : undefined;
  if ((pane !== 'terminal' && pane !== 'board' && pane !== 'shell') || pane === activePane) return;
  activePane = pane;
  const focusedId = getFocusedSessionId();
  const focusedPill = focusedId ? pillById.get(focusedId) : undefined;
  if (focusedId && focusedPill) paintPillSplit(focusedPill, focusedId, boardTitlesById());
}

function detachablePaneDragged(): 'board' | 'shell' | null {
  const focusedId = getFocusedSessionId();
  const draggedPane = paneLayout?.draggedPane() ?? null;
  if (draggedPane === 'board' && splitBoardIdOf(focusedId)) return 'board';
  if (draggedPane === 'shell' && splitShellIdOf(focusedId)) return 'shell';
  return null;
}

function paintUnsplitSlot() {
  const focusedId = getFocusedSessionId();
  const focusedRow = focusedId ? pillById.get(focusedId)?._row : undefined;
  const nextAfterRow = detachablePaneDragged() ? focusedRow ?? null : null;
  if (!nextAfterRow) isUnsplitOver.update(false);
  if (nextAfterRow === unsplitAfterRow) return;
  unsplitAfterRow = nextAfterRow;
  publishRail();
}

function isUnsplitDrag() {
  return detachablePaneDragged() !== null && unsplitAfterRow !== null;
}

function onRailDragOver(event: DragEvent) {
  if (!isUnsplitDrag()) return;
  event.preventDefault();
  isUnsplitOver.update(true);
}

function onRailDrop(event: DragEvent) {
  const focusedId = getFocusedSessionId();
  const detachedPane = detachablePaneDragged();
  if (!isUnsplitDrag() || !focusedId) return;
  event.preventDefault();
  activePane = 'terminal';
  if (detachedPane === 'board') closeOperatorSplit(focusedId);
  if (detachedPane === 'shell') detachShell(focusedId);
  refreshFocusRoster();
  focusSessionInputAfterSettle(sessionUIs.get(focusedId), focusedId);
}

function boardChangeToShowOf(sessionId: string | null) {
  if (!active || !sessionId || centeredBoardId) return null;
  const unshownChange = unshownAgentChangeOf(sessionId);
  const changedBoard = boardsConnectedTo(sessionId).find((board) => board.id === unshownChange?.boardId);
  if (!changedBoard) return null;
  return { sessionId, boardId: changedBoard.id };
}

setKeyClaimTest('show-board-change', () => boardChangeToShowOf(getFocusedSessionId()) !== null);

function paintShowBoardChangeButton(): void {
  if (!showBoardChangeButton) return;
  showBoardChangeButton.toggleAttribute('data-slot-held', boardChangeToShowOf(getFocusedSessionId()) === null);
}
onAgentChange(paintShowBoardChangeButton);
setKeyClaimTest('shell-focus', () => focusedSessionWithShell() !== null);

function focusedSessionWithShell(): string | null {
  const focusedId = getFocusedSessionId();
  if (!active || !focusedId || centeredBoardId) return null;
  return splitShellIdOf(focusedId) ? focusedId : null;
}

function sessionPanesOf(sessionId: string): Pane[] {
  const boardPanes: Pane[] = splitBoardIdOf(sessionId) ? ['board'] : [];
  const shellPanes: Pane[] = splitShellIdOf(sessionId) ? ['shell'] : [];
  return ['terminal', ...boardPanes, ...shellPanes];
}

export function toggleShellFocus(): boolean {
  const hostId = focusedSessionWithShell();
  if (!hostId) return false;
  const isShellFocused = paneLayout?.windowOf('shell').body.contains(document.activeElement) ?? false;
  onPillPick(hostId, isShellFocused ? 'terminal' : 'shell');
  return true;
}

function frameUnshownAgentChange(sessionId: string, boardId: string): void {
  const unshownChange = unshownAgentChangeOf(sessionId);
  if (unshownChange?.boardId !== boardId) return;
  markAgentChangeShown(sessionId, unshownChange.change);
  requestBoardFocus({ boardId, change: unshownChange.change });
}

export function showFocusedBoardChange(): boolean {
  const target = boardChangeToShowOf(getFocusedSessionId());
  if (!target) return false;
  frameUnshownAgentChange(target.sessionId, target.boardId);
  paintShowBoardChangeButton();
  if (splitBoardBySession[target.sessionId] !== target.boardId) {
    openOperatorSplit(target.sessionId, target.boardId);
    refreshFocusRoster();
  }
  onPillPick(target.sessionId, 'board');
  return true;
}

function splitSessionWithBoard(sessionId: string, boardId: string) {
  const board = boardSummariesOf().find((summary) => summary.id === boardId);
  if (!board || !sessionUIs.has(sessionId)) return;
  openOperatorSplit(sessionId, boardId);
  if (getFocusedSessionId() === sessionId) {
    refreshFocusRoster();
    return;
  }
  focusSession(sessionId);
}

function openOperatorSplit(sessionId: string, boardId: string) {
  connectSessionToBoard(boardId, sessionId).then(reportBoardAttachmentRefusal);
  saveSplits(openBoardSplit(splitBoardBySession, sessionId, boardId));
}

function closeOperatorSplit(sessionId: string) {
  const closedBoardId = splitBoardBySession[sessionId];
  saveSplits(closeSplit(splitBoardBySession, sessionId));
  if (closedBoardId) detachBoardFromSession(closedBoardId, sessionId).then(reportBoardAttachmentRefusal);
}

function reportBoardAttachmentRefusal(outcome: Awaited<ReturnType<typeof connectSessionToBoard>>) {
  if (!outcome.ok) reportToServerLog('focus', `changing the board beside a session failed: ${outcome.error}`);
}

const RAIL_BOUNDS = { minPx: 280, maxPx: 480 };
const RAIL_KEY_STEP_PX = 16;

function wireRailResizer(resizer: HTMLElement | null) {
  if (!resizer || !railEl) return;
  wireColumnResizer({
    resizer,
    column: railEl,
    widthHost: railEl,
    widthProperty: '--rail-width',
    bounds: RAIL_BOUNDS,
    keyStepPx: RAIL_KEY_STEP_PX,
    getStoredWidth: getRailWidth,
    setStoredWidth: setRailWidth,
  });
}

function onRailClick(event: MouseEvent) {
  const pressedGroupKey = foldPressedGroupKey(event.target);
  if (pressedGroupKey) toggleProjectFold(pressedGroupKey);
  if (!pressedGroupKey) onRowClick(event);
}

function onRailKeydown(e: KeyboardEvent) {
  if (e.key === 'Delete' || e.key === 'Backspace') {
    const target = e.target instanceof HTMLElement ? e.target : null;
    const id = target?.dataset.id;
    if (!id || pillById.get(id) !== target) return;
    e.preventDefault();
    requestSessionRemoval(id);
    return;
  }
  const step = arrowStep(e);
  if (!step) return;

  const rows = railRowsInOrder();
  const currentRow = rows.find((row) => row === e.target) ?? (railTabStopId ? pillById.get(railTabStopId) : null);
  const currentIndex = currentRow ? rows.indexOf(currentRow) : -1;
  const nextIndex = pickAdjacent(rows.map((_, index) => String(index)), currentIndex === -1 ? null : String(currentIndex), step);
  const nextRow = nextIndex == null ? null : rows[Number(nextIndex)];
  if (!nextRow) return;
  e.preventDefault();
  if (nextRow.dataset.id) setRailTabStop(nextRow.dataset.id);
  nextRow.focus();
}

function railRowsInOrder() {
  if (!railEl) return [];
  return [...railEl.querySelectorAll<HTMLElement>('button.session-row[data-id], button.session-row[data-board-id]')].filter((row) => !row.closest('details:not([open]), .focus-rail-list[data-folded="true"] > :not([data-viewed="true"], .focus-board-archive), .focus-rail-list[data-folded="true"] .focus-board-archive-list > :not([data-viewed="true"])'));
}

function sessionsWithAttachedShells() {
  return orderRoster(readSessionRows(sessionName), savedSessionOrder());
}

function orderedSessions() {
  const attachedShellIds = new Set(Object.values(currentShellSplits()));
  return sessionsWithAttachedShells().filter((row) => !attachedShellIds.has(row.id));
}

function pillOfSession(sessionId: string) {
  return pillById.get(hostSessionOfShell(sessionId) ?? sessionId);
}

function savedSessionOrder(): string[] {
  return sessionOrderOf(settingsPayloadSnapshot());
}

export function forgetSessionInSavedOrder(sessionId: string) {
  const sessionOrder = savedSessionOrder();
  if (!sessionOrder.includes(sessionId)) return;
  patchSettingsPayload({ sessionOrder: sessionOrder.filter((id) => id !== sessionId) });
}

export function saveSessionOrder(nextSessionOrder: string[], repaint: () => void) {
  void updateSettingsAction({ settings: { sessionOrder: nextSessionOrder } }).then(() => {
    repaint();
  });
  repaint();
}

onSettingsPayloadChanged(() => {
  refreshFocusRoster();
});

function buildPill(id: string) {
  const { row: pill, refs } = buildSessionRow();
  pill.dataset.id = id;
  pill.setAttribute('role', 'option');
  pill.draggable = true;

  const { item, removeButton } = wrapSessionRow(pill, 'Remove session', () => requestSessionRemoval(id), () => undoPendingClose(id));
  item.setAttribute('role', 'presentation');
  removeButton.tabIndex = -1;
  return Object.assign(pill, { _refs: refs, _row: item });
}

function memberPaneOf(target: EventTarget | null): Pane {
  return memberPaneNamed(target instanceof Element ? target.closest<HTMLElement>('[data-member]')?.dataset.member : undefined);
}

function rowPartsOf(target: EventTarget | null) {
  if (!(target instanceof Element)) return null;
  const item = target.closest<HTMLElement>('.session-row-item');
  const row = item?.querySelector<HTMLElement>(':scope > .session-row');
  if (!item || !row) return null;
  return { item, row, isInRow: row.contains(target), sessionId: row.dataset.id ?? null, boardId: row.dataset.boardId ?? null };
}

function onRowClick(event: MouseEvent) {
  const parts = rowPartsOf(event.target);
  if (!parts?.isInRow) return;
  if (parts.boardId) centerBoard(parts.boardId);
  if (parts.sessionId) onPillPick(parts.sessionId, memberPaneOf(event.target));
}

function tetherRowOf(target: EventTarget | null, relatedTarget: EventTarget | null, isEntering: boolean) {
  const parts = rowPartsOf(target);
  if (!railHeadEl || !parts?.isInRow || !parts.sessionId) return;
  if (relatedTarget instanceof Node && parts.row.contains(relatedTarget)) return;
  tetherAttentionTile(railHeadEl, isEntering ? parts.sessionId : null);
}

function startBoardRowDrag(event: DragEvent, boardId: string) {
  event.dataTransfer?.setData(BOARD_ROW_MIME, boardId);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'link';
}

function isBoardRowDrag(event: DragEvent) {
  return event.dataTransfer?.types.includes(BOARD_ROW_MIME) === true;
}

function isShellAttachDrag(event: DragEvent, hostId: string | null) {
  return isSessionRowDrag(event) && canAttachShell(draggedSessionId, hostId);
}

function splitSessionWithShell(sessionId: string, shellId: string) {
  attachShell(sessionId, shellId);
  activePane = 'shell';
  if (getFocusedSessionId() === sessionId) {
    refreshFocusRoster();
    return;
  }
  focusSession(sessionId);
}

function shellPaneOfDrag(event: DragEvent): Pane | null {
  if (centeredBoardId || !isShellAttachDrag(event, getFocusedSessionId())) return null;
  return 'shell';
}

function dropDraggedShellOnFocused() {
  const focusedId = getFocusedSessionId();
  const shellId = draggedSessionId;
  draggedSessionId = null;
  if (focusedId && shellId) splitSessionWithShell(focusedId, shellId);
}

function isSessionRowDrag(event: DragEvent) {
  return draggedSessionId !== null && event.dataTransfer?.types.includes(SESSION_ROW_MIME) === true;
}

function canDropSessionOn(targetId: string) {
  const draggedRow = draggedSessionId ? rosterRowById.get(draggedSessionId) : undefined;
  const targetRow = rosterRowById.get(targetId);
  if (!draggedRow || !targetRow) return false;
  return canDropRow(draggedRow, targetRow, (row) => rosterGroupKeyBySessionId.get(row.id) ?? '', new Set(rosterRowById.keys()));
}

function railRowsInRailOrder() {
  return lastRailOrder.flatMap((id) => rosterRowById.get(id) ?? []);
}

function clearSessionDropMarker() {
  for (const marked of railEl?.querySelectorAll<HTMLElement>('.session-row-item[data-drop-target]') ?? []) delete marked.dataset.dropTarget;
}

function markSessionDrop(targetId: string, side: 'before' | 'after') {
  const anchorItem = pillById.get(dropAnchorId(railRowsInRailOrder(), targetId, side))?._row;
  if (anchorItem?.dataset.dropTarget === side) return;
  clearSessionDropMarker();
  if (anchorItem) anchorItem.dataset.dropTarget = side;
}

function onRowDragStart(event: DragEvent) {
  const parts = rowPartsOf(event.target);
  if (!parts?.isInRow) return;
  if (parts.boardId) startBoardRowDrag(event, parts.boardId);
  if (!parts.sessionId) return;
  const splitBoardId = pressedPane === 'board' ? splitBoardIdOf(parts.sessionId) : null;
  if (splitBoardId) {
    startBoardRowDrag(event, splitBoardId);
    return;
  }
  const draggedId = (pressedPane === 'shell' ? splitShellIdOf(parts.sessionId) : null) ?? parts.sessionId;
  draggedSessionId = draggedId;
  event.dataTransfer?.setData(SESSION_ROW_MIME, draggedId);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function onRowDragEnd() {
  draggedSessionId = null;
  clearSessionDropMarker();
}

function rowDropOf(event: DragEvent, sessionId: string) {
  return decideRowDrop({
    isBoardDrag: isBoardRowDrag(event),
    draggedSessionId: isSessionRowDrag(event) ? draggedSessionId : null,
    canAttachShell: isShellAttachDrag(event, sessionId),
    canReorder: canDropSessionOn(sessionId),
  });
}

function onRowDragOver(event: DragEvent) {
  const parts = rowPartsOf(event.target);
  if (!parts?.sessionId) return;
  const drop = rowDropOf(event, parts.sessionId);
  if (drop.kind === 'none') return;
  event.preventDefault();
  if (drop.kind === 'reorder') {
    markSessionDrop(parts.sessionId, dropSideOf(parts.item.getBoundingClientRect(), event.clientY));
    return;
  }
  parts.item.toggleAttribute('data-split-drop', true);
}

function onRowDragLeave(event: DragEvent) {
  const parts = rowPartsOf(event.target);
  if (!parts?.sessionId) return;
  const isStillInside = (element: HTMLElement | null) => event.relatedTarget instanceof Node && element?.contains(event.relatedTarget) === true;
  if (!isStillInside(parts.item)) parts.item.removeAttribute('data-split-drop');
  if (!isStillInside(railEl)) clearSessionDropMarker();
}

function onRowDrop(event: DragEvent) {
  const parts = rowPartsOf(event.target);
  if (!parts?.sessionId) return;
  const { item, sessionId } = parts;
  item.removeAttribute('data-split-drop');
  clearSessionDropMarker();
  const drop = rowDropOf(event, sessionId);
  const boardId = event.dataTransfer?.getData(BOARD_ROW_MIME);
  if (drop.kind === 'none' || (drop.kind === 'split-board' && !boardId)) return;
  event.preventDefault();
  if (drop.kind === 'split-board' && boardId) {
    splitSessionWithBoard(sessionId, boardId);
    return;
  }
  const droppedId = draggedSessionId;
  draggedSessionId = null;
  if (drop.kind === 'attach-shell') splitSessionWithShell(sessionId, drop.shellId);
  if (drop.kind === 'reorder' && droppedId) saveSessionOrder(sessionOrderAfterDrop(railRowsInRailOrder(), savedSessionOrder(), droppedId, sessionId, dropSideOf(item.getBoundingClientRect(), event.clientY)), refreshFocusRoster);
}

function onPillPick(id: string, pane: Pane = 'terminal') {
  const ui = requestSessionOpen(id);
  if (!ui) return;
  activePane = pickablePaneOf(id, pane);
  focusSession(id);
  const pill = pillById.get(id);
  if (pill) paintPillSplit(pill, id, boardTitlesById());
  if (activePane === 'board') {
    focusBoardPaneAfterSettle(id);
    return;
  }
  const shellId = activePane === 'shell' ? splitShellIdOf(id) : null;
  if (shellId) {
    focusSessionInputAfterSettle(sessionUIs.get(shellId), id);
    return;
  }
  focusSessionInputAfterSettle(ui, id);
}

function pickablePaneOf(sessionId: string, pane: Pane): Pane {
  if (pane === 'board' && splitBoardIdOf(sessionId)) return 'board';
  if (pane === 'shell' && splitShellIdOf(sessionId)) return 'shell';
  return 'terminal';
}

function focusBoardPaneAfterSettle(id: string) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (active && getFocusedSessionId() === id) paneLayout?.windowOf('board').body.focus({ preventScroll: true });
  }));
}

function onPillCycle(id: string) {
  const ui = requestSessionOpen(id);
  if (ui) centerOpenedSession(ui, id);
}

function centerOpenedSession(ui: SessionUi, id: string) {
  focusSession(id);
  focusSessionInputAfterSettle(ui, id);
}

function boardTitlesById() {
  return new Map(boardSummariesOf().map((board) => [board.id, board.title]));
}

function paintPillSplit(pill: FocusPill, id: string, boardTitleById: ReadonlyMap<string, string>) {
  const boardId = splitBoardIdOf(id);
  const boardTitle = boardId ? boardTitleById.get(boardId) ?? null : null;
  const board = boardId && boardTitle !== null ? { id: boardId, title: boardTitle } : null;
  const shellId = splitShellIdOf(id);
  const shellUi = shellId ? sessionUIs.get(shellId) : undefined;
  const shell = shellId && shellUi ? { id: shellId, title: sessionName(shellUi) } : null;
  const isSplit = board !== null || shell !== null;
  paintSessionRowSplit(pill, { board, shell }, id === getFocusedSessionId() && isSplit ? activePane : null);
}

function paintPill(pill: FocusPill, { id, ui, state, name }: RosterRow, attentionPosition: number | null) {
  const mergeStatus = mergeStatusById.get(id) || 'none';
  pill.classList.toggle('focused', id === getFocusedSessionId());
  paintSessionRow(pill, pill._refs, { ui, state, name: name ?? '', mergeStatus: mergeStatus === 'none' ? '' : mergeStatus, attentionPosition });
  const isTabStop = id === railTabStopId;
  writeAttributeIfChanged(pill, 'aria-selected', String(isTabStop));
  writeAttributeIfChanged(pill, 'tabindex', isTabStop ? '0' : '-1');
}

function renderPillActivity(ui: SessionUi, kind: ActivityRenderKind) {
  if (!active) return;
  const id = ui?.card?.dataset.id;
  const pill = id ? pillById.get(id) : null;
  if (!pill) return;
  if (kind === 'flag') {
    pill.dataset.activity = ui._activity || '';
    return;
  }
  pulseActivityGlyph(pill._refs?.glyph);
}
addActivityRenderer(renderPillActivity);

onLiveSessionTick((id, ui) => {
  if (!active) return;
  const pill = pillById.get(id);
  if (pill) writeTextIfChanged(pill._refs.elapsed, sessionElapsedText(ui));
});

const paintedAttentionPositionById = new Map<string, number | null>();

export function refreshFocusRoster(dirtySessionIds?: ReadonlySet<string>) {
  if (!active) return;
  if (!railEl) return;
  const order = orderedSessions();
  const groups = groupsOf(order);
  rosterRowById = new Map(order.map((row) => [row.id, row]));
  rosterGroupKeyBySessionId = new Map(groups.groups.flatMap((group) => group.rows.map((row) => [row.id, group.key] as const)));
  const boardSummaries = boardSummariesOf();
  if (centeredBoardId && !boardSummaries.some((summary) => summary.id === centeredBoardId)) centeredBoardId = null;
  const boardsOfProject = boardsByProject(boardSummaries.filter((board) => !isBoardDeleting(board.id) && !isCodeMapBoardTitle(board.title)), currentLiveSplits(), rosterGroupKeyBySessionId);
  const groupsWithBoards = withBoardProjects(groups, boardsOfProject.keys());
  const boardTitleById = new Map(boardSummaries.map((board) => [board.id, board.title]));
  const placedBoardIds = new Set<string>();
  const seen = new Set<string>();
  const attentionRows = sessionsWithAttachedShells();
  const attentionTiles = orderAttentionLine(attentionRows, getFocusedSessionId());
  const attentionPositionById = new Map(attentionTiles.map(({ id }, index) => [id, index + 1]));

  const paintRows = (rows: RosterRow[]) => {
    const newIds = new Set<string>();
    for (const { id } of rows) {
      seen.add(id);
      if (pillById.has(id)) continue;
      pillById.set(id, buildPill(id));
      newIds.add(id);
    }
    for (const row of rows) {
      const { id } = row;
      const pill = pillById.get(id);
      if (!pill) continue;
      const attentionPosition = attentionPositionById.get(id) ?? null;
      const isPaintNeeded = !dirtySessionIds || newIds.has(id) || dirtySessionIds.has(id) || paintedAttentionPositionById.get(id) !== attentionPosition;
      if (isPaintNeeded) paintPill(pill, row, attentionPosition);
      writeDataIfChanged(pill._row, 'viewed', String(id === getFocusedSessionId()));
      paintPillSplit(pill, id, boardTitleById);
      paintedAttentionPositionById.set(id, attentionPosition);
    }
    return rows.flatMap(({ id }) => pillById.get(id)?._row ?? []);
  };

  placedRailGroups = groupsWithBoards.groups.map((group) => ({
    header: rosterGroupHeaderModel(group, { isFolded: foldedProjectKeys.has(group.key), hasWaitingSession: countAttentionByKind(group.rows).waitingCount > 0 }),
    sessionNodes: paintRows(group.rows),
    boardNodes: boardNodesOf(boardsOfProject.get(group.key), placedBoardIds),
  }));
  for (const boardId of boardRowById.keys()) {
    if (!placedBoardIds.has(boardId)) boardRowById.delete(boardId);
  }

  for (const id of pillById.keys()) {
    if (!seen.has(id)) {
      pillById.delete(id);
      paintedAttentionPositionById.delete(id);
      if (id === railTabStopId) railTabStopId = null;
    }
  }

  for (const id of [...mergeStatusById.keys()]) {
    if (!sessionUIs.has(id)) mergeStatusById.delete(id);
  }

  publishRail();

  const previousRailOrder = lastRailOrder;
  lastRailOrder = visibleOrder(groups);

  const staleFocusedId = getFocusedSessionId();
  if (staleFocusedId && !isSessionShown(staleFocusedId)) {
    closeSessionPage();
    uiState.dispatch('focusSession', null);
    railTabStopId = null;
    const neighborId = pickNeighborOfRemoved(previousRailOrder, staleFocusedId);
    if (neighborId) {
      const wasTerminalFocusLost = !document.activeElement || document.activeElement === document.body;
      focusSession(neighborId);
      if (wasTerminalFocusLost) focusSessionInputAfterSettle(sessionUIs.get(neighborId), neighborId);
      return;
    }
  }

  updateCenter();
  const centeredId = getFocusedSessionId();
  const ui = centeredId ? sessionUIs.get(centeredId) : undefined;
  const isNewlyCentered = centeredId !== null && ui !== undefined && ui.card.parentElement !== cardSlotEl;
  if (isNewlyCentered) {
    closeSessionPage();
    borrowToCenter(ui, centeredId);
  }
  paintShellPane(centeredBoardId ? null : centeredId);
  pageButtons?.showSession(centeredBoardId ? null : centeredId);
  paintShowBoardChangeButton();
  paintBoardPane();
  paintUnsplitSlot();
  updateRailHead(attentionRows, attentionTiles);
}

function buildBoardRow(boardId: string) {
  const { row: boardRow, refs } = buildSessionRow();
  boardRow.dataset.boardId = boardId;
  boardRow.draggable = true;
  const { item, removeButton } = wrapSessionRow(boardRow, 'Remove board', () => beginPendingBoardDelete(boardId), () => undoPendingBoardDelete(boardId));
  removeButton.tabIndex = -1;
  item.dataset.boardNode = boardId;
  return Object.assign(boardRow, { _refs: refs, _row: item });
}

function connectedSessionNameOf(board: BoardSummary) {
  const connectedUi = board.connectedSessionIds.map((sessionId) => sessionUIs.get(sessionId)).find((ui) => ui !== undefined);
  return connectedUi ? sessionName(connectedUi) : null;
}

function paintedBoardRowOf(board: BoardSummary, placedBoardIds: Set<string>) {
  let row = boardRowById.get(board.id);
  if (!row) { row = buildBoardRow(board.id); boardRowById.set(board.id, row); }
  paintBoardRow(row, row._refs, board.title, connectedSessionNameOf(board), pendingBoardDeleteStartedAt(board.id));
  row.classList.toggle('focused', board.id === centeredBoardId);
  writeDataIfChanged(row._row, 'viewed', String(board.id === centeredBoardId));
  placedBoardIds.add(board.id);
  return row._row;
}

function boardNodesOf(projectBoards: ProjectBoards<BoardSummary> | undefined, placedBoardIds: Set<string>) {
  return {
    active: projectBoards?.active.map((board) => paintedBoardRowOf(board, placedBoardIds)) ?? [],
    archived: projectBoards?.archived.map((board) => paintedBoardRowOf(board, placedBoardIds)) ?? [],
  };
}

function centerBoard(boardId: string) {
  if (!active) return;
  releaseCenter();
  centeredBoardId = boardId;
  setRailTabStop(null);
  refreshFocusRoster();
}

function pickNeighborOfRemoved(previousRailOrder: readonly string[], removedId: string) {
  const survivorsAndRemoved = previousRailOrder.filter((id) => id === removedId || isSessionShown(id));
  if (survivorsAndRemoved.length < 2) return lastRailOrder.find((id) => isSessionShown(id)) ?? null;
  const isRemovedLast = survivorsAndRemoved.indexOf(removedId) === survivorsAndRemoved.length - 1;
  return pickAdjacent(survivorsAndRemoved, removedId, isRemovedLast ? -1 : 1);
}

function attentionLine() {
  return orderAttentionLine(sessionsWithAttachedShells(), getFocusedSessionId());
}

function updateRailHead(rosterOrderedRows: readonly RosterRow[], attentionTiles: readonly AttentionTile[]) {
  if (!railHeadEl) return;
  paintAttentionBanner(railHeadEl, countAttentionByKind(rosterOrderedRows), attentionTiles);
  if (railLedgerEl) paintAttentionLedger(railLedgerEl, rosterOrderedRows);
}

export function focusNextAttention() {
  if (!active) return;
  if (railHeadEl) pressAttentionBanner(railHeadEl);
  const nextId = attentionLine()[0]?.id;
  if (nextId) openAttentionSession(nextId);
}

function openAttentionSession(id: string) {
  if (!active) return;
  requestSessionOpen(id);
  pillOfSession(id)?.scrollIntoView({ block: 'nearest' });
  if (railHeadEl) sendAttentionTileToRow(railHeadEl, id, () => flashAttention(id));
  focusSession(id);
  focusSessionInputAfterSettle(sessionUIs.get(id), id);
}

function isMenuHoldingFocus(): boolean {
  return Boolean(document.activeElement?.closest('[role="menu"], [aria-haspopup][aria-expanded="true"]'));
}

function focusSessionInputAfterSettle(ui: SessionUi | null | undefined, id: string) {
  if (!ui) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!active || getFocusedSessionId() !== id || isMenuHoldingFocus()) return;
    ui.term?.focus();
  }));
}

function flashAttention(id: string) {
  if (reducedMotion?.matches || document.hidden) return;
  const pill = pillOfSession(id);
  if (pill?.animate) {
    pill.animate(
      [
        { transform: 'scale(1)' },
        { transform: 'scale(1.045)', offset: 0.3 },
        { transform: 'scale(1)' },
      ],
      { duration: 360, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
    pill._row.animate(
      [{ boxShadow: '0 0 0 3px var(--accent)' }, { boxShadow: '0 0 0 3px transparent' }],
      { duration: 700, easing: 'ease-out' },
    );
  }
  const card = sessionUIs.get(id)?.card;
  if (card?.animate) {
    card.animate([{ opacity: 0.8 }, { opacity: 1 }], { duration: 240, easing: 'ease-out' });
  }
}

function lendHeader(header: HTMLElement | null, titleSlot: HTMLElement) {
  for (const staleHeader of titleSlot.querySelectorAll(':scope > .session-card-header')) {
    if (staleHeader !== header) staleHeader.remove();
  }
  adoptElement(header, titleSlot);
}

function borrowToCenter(ui: SessionUi, id: string) {
  if (!cardSlotEl || !paneLayout) return;
  const header = queryCardPart(ui.card, '.session-card-header');
  borrowCard(ui, id, cardSlotEl, {
    className: 'focus-centered',
    onRelease: () => releaseElement(header, ui.card),
  });
  lendHeader(header, paneLayout.windowOf('terminal').titleSlot);
  setTerminalActiveViewer(ui, id, true);
}

function paintShellPane(centeredId: string | null) {
  if (!paneLayout) return;
  const shellId = splitShellIdOf(centeredId);
  const shellUi = shellId ? sessionUIs.get(shellId) : undefined;
  if (!shellId || !shellUi) {
    if (getBorrowedCardId('shell')) releaseCard('shell');
    return;
  }
  const shellWindow = paneLayout.windowOf('shell');
  if (shellUi.card.parentElement === shellWindow.body) return;
  const header = queryCardPart(shellUi.card, '.session-card-header');
  borrowCard(shellUi, shellId, shellWindow.body, { slot: 'shell', className: 'focus-centered', onRelease: () => releaseElement(header, shellUi.card) });
  lendHeader(header, shellWindow.titleSlot);
  setTerminalActiveViewer(shellUi, shellId, true);
}

function loadBoardsView() {
  boardsViewLoad ??= import('../whiteboard/boards-view.ts').then((boardsView) => {
    loadedBoardsView = boardsView;
    boardsView.onBoardPicked(onPaneBoardPicked);
    return boardsView;
  });
  return boardsViewLoad;
}

function reportBoardsViewLoadFailure(error: unknown) {
  boardsViewLoad = null;
  reportToServerLog('focus', `the board pane failed to load: ${describeFailure(error)}`);
}

function showPanes(panes: readonly Pane[]) {
  const panesKey = panes.join(',');
  if (!paneLayout || shownPanesKey === panesKey) return;
  shownPanesKey = panesKey;
  paneLayout.showPanes(new Set(panes));
}

function paintBoardPane() {
  if (centeredBoardId) {
    showPanes(['board']);
    showBoard(null, centeredBoardId);
    return;
  }
  const centeredId = getFocusedSessionId();
  const boardId = splitBoardIdOf(centeredId);
  showPanes(centeredId ? sessionPanesOf(centeredId) : ['terminal']);
  if (!centeredId || !boardId) {
    shownBoardKey = null;
    return;
  }
  showBoard(centeredId, boardId);
}

function showBoard(sessionId: string | null, boardId: string) {
  const boardKey = `${sessionId ?? ''}\n${boardId}`;
  const isNewSubject = shownBoardKey !== boardKey;
  shownBoardKey = boardKey;
  loadBoardsView().then((boardsView) => placeBoardPane(boardsView, sessionId, isNewSubject ? boardId : null), reportBoardsViewLoadFailure);
}

function onPaneBoardPicked(boardId: string) {
  if (!active) return;
  if (centeredBoardId) {
    centeredBoardId = boardId;
    shownBoardKey = `\n${boardId}`;
    refreshFocusRoster();
    return;
  }
  const sessionId = getFocusedSessionId();
  if (!sessionId) return;
  openOperatorSplit(sessionId, boardId);
  shownBoardKey = `${sessionId}\n${boardId}`;
  refreshFocusRoster();
}

function placeBoardPane(boardsView: BoardsViewModule, sessionId: string | null, boardId: string | null) {
  if (!paneLayout || getFocusedSessionId() !== sessionId) return;
  const boardBody = paneLayout.windowOf('board').body;
  const host = boardsView.mountBoardHost();
  if (host.parentElement !== boardBody) boardBody.replaceChildren(host);
  boardsView.placeBoardTitle(paneLayout.windowOf('board').titleSlot);
  if (boardId) boardsView.showBoardBeside(boardId, sessionId);
}

export function reopenFocusBoard() {
  if (!active || shownBoardKey === null) return;
  loadedBoardsView?.reopenSelectedBoard();
}

export function openRequestedBoardInFocus() {
  const request = takeOpenBoardRequest();
  if (!active || !request?.sessionId || !sessionUIs.has(request.sessionId)) return;
  splitSessionWithBoard(request.sessionId, request.boardId);
}

function releaseCenter() {
  closeSessionPage();
  const centeredId = getFocusedSessionId();
  if (!centeredId) return;
  if (getBorrowedCardId() === centeredId) releaseCard();
  if (getBorrowedCardId('shell')) releaseCard('shell');
  uiState.dispatch('focusSession', null);
}

function focusSession(requestedId: string) {
  const id = hostSessionOfShell(requestedId) ?? requestedId;
  const ui = sessionUIs.get(id);
  if (!active || !ui) return;
  if (isStudioSession(ui)) {
    openStudioTab();
    return;
  }
  markSessionSeen(id);
  selectSession(id);
  if (id === getFocusedSessionId()) return;
  releaseCenter();
  centeredBoardId = null;
  uiState.dispatch('focusSession', id);
  railTabStopId = id;
  refreshFocusRoster();
}

function updateCenter() {
  if (!emptyEl || !emptyTitleEl || !emptyDescEl) return;
  const centeredId = getFocusedSessionId();
  const has = Boolean(centeredBoardId) || Boolean(centeredId && sessionUIs.has(centeredId));
  const hasSessions = sessionUIs.size > 0;
  writeHiddenIfChanged(emptyEl, has);
  if (paneLayout) writeHiddenIfChanged(paneLayout.element, !has);
  showFirstRunChecklist(emptyEl, !hasSessions);
  writeHiddenIfChanged(emptyTitleEl, !hasSessions);
  writeHiddenIfChanged(emptyDescEl, !hasSessions);
  if (has || !hasSessions) return;

  writeTextIfChanged(emptyTitleEl, 'No session selected');
  writeTextIfChanged(emptyDescEl, 'Select a session from the rail on the left to focus it here.');
}

export function setFocusMergeStatus(id: unknown, mergeStatus: unknown) {
  mergeStatusById.set(sessionIdOf(id), typeof mergeStatus === 'string' && mergeStatus ? mergeStatus : 'none');
  if (active) refreshFocusRoster();
}

const focusPageHost: SessionPageHost = {
  placement: 'overlay',
  sessionId: () => (active && centerEl && !centeredBoardId ? getFocusedSessionId() : null),
  elementFor: () => {
    const centeredCard = sessionUIs.get(getFocusedSessionId() ?? '')?.card;
    if (!centeredCard) throw new Error('Focus view has no centered session');
    return centeredCard;
  },
  didShow: () => {},
  didHide: focusCenteredSessionInput,
};

export function focusCenteredSessionInput() {
  const centeredId = getFocusedSessionId();
  if (centeredId) focusSessionInputAfterSettle(sessionUIs.get(centeredId), centeredId);
}

export function openChangesInFocus(path: string | null = null) {
  const centeredId = getFocusedSessionId();
  if (centeredId) openSessionPage('changes', centeredId, path);
}

export function centerSessionQuietly(id: string) {
  if (!active || !sessionUIs.has(id)) return;
  focusSession(id);
}

export function focusNthInRail(n: number) {
  if (!active) return;
  const id = railVisibleIds()[n - 1];
  if (id && isSessionShown(id)) onPillPick(id);
}

export function focusAdjacentInRail(dir: number) {
  if (!active) return;
  const cyclableIds = railVisibleIds().filter((railId) => railId === railTabStopId || isSessionShown(railId));
  const id = pickAdjacent(cyclableIds, railTabStopId, dir);
  if (id == null || !isSessionShown(id)) return;
  onPillCycle(id);
  pillById.get(id)?.scrollIntoView({ block: 'nearest' });
}

window.addEventListener('focus', () => {
  const centeredId = getFocusedSessionId();
  if (active && centeredId) markSessionSeen(centeredId);
});

export function activateFocusView() {
  if (!railEl) return;
  active = true;
  setSessionPageHost(focusPageHost);

  releaseCenter();
  railTabStopId = null;
  refreshFocusRoster();
  if (isAttentionJumpActivating && attentionJumpTargetId) {
    openAttentionSession(attentionJumpTargetId);
    return;
  }
  if (isAttentionJumpActivating && attentionLine().length > 0) {
    focusNextAttention();
    return;
  }
  if (isAttentionJumpActivating && railHeadEl) pressAttentionBanner(railHeadEl);
  restoreFocusedSession();
}

export function activateFocusOnNextAttention(activateFocus: () => void, targetSessionId: string | null = null) {
  isAttentionJumpActivating = true;
  attentionJumpTargetId = targetSessionId;
  try {
    activateFocus();
  } finally {
    isAttentionJumpActivating = false;
    attentionJumpTargetId = null;
  }
}

export function restoreFocusedSession() {
  if (!active || getFocusedSessionId() || centeredBoardId) return;
  const id = getRestorableSessionId();
  if (!id) return;
  focusSession(id);
}

export function deactivateFocusView() {
  if (!active) return;
  releaseCenter();
  releaseSessionPageHost(focusPageHost);
  railTabStopId = null;
  active = false;
}
