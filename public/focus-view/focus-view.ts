import { borrowCard, getBorrowedCardId, releaseCard } from '../card-host.ts';
import { adoptElement, releaseElement } from '../dom-helpers.ts';
import { showFirstRunChecklist } from '../onboarding/first-run-loader.ts';
import { getRestorableSessionId, isSessionShown, readSessionRows, requestSessionOpen, requestSessionRemoval, selectSession, undoPendingClose } from '../session-actions.ts';
import { markSessionSeen } from '../session-card/lifecycle.ts';
import { addActivityRenderer, pulseActivityGlyph, type ActivityRenderKind } from '../session-card/activity.ts';
import { buildNextAttentionKeys, setKeyClaimTest, SHORTCUT_PLATFORM } from '../shortcuts.ts';
import { railAriaKeyShortcuts } from '../shortcuts-core.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { sessionIdOf, sessionName, sessionUIs } from '../session-card/card-registry.ts';
import { queryCardPart } from '../session-card/SessionCard.tsx';
import { writeHiddenIfChanged, writeTextIfChanged } from '../status-paint.ts';
import { onLiveSessionTick, sessionElapsedText } from '../session-card/session-tick.ts';
import { setTerminalActiveViewer } from '../session-card/terminal.ts';
import { SHELL_AGENT_ID } from '../session-card/agent-core.ts';
import { getRailFoldedProjectKeys, isRailCollapsed, setRailCollapsed, setRailFoldedProjectKeys, forgetSplitsSavedInThisBrowser, splitsSavedInThisBrowser } from '../ui-prefs.ts';
import { uiState } from '../ui-state-core.ts';
import { canDropRow, countAttentionByKind, dropAnchorId, orderAttentionLine, pickAdjacent, sessionOrderAfterDrop, sessionOrderOf } from '../attention-core.ts';
import type { SplitBoardBySession } from './roster-groups-core.ts';
import { closeSplit, liveShellSplits, liveSplits, openBoardSplit, openSplit, pickNeighborOfRemoved, savedBoardPairsOf, savedShellPairsOf, splitsOfBoards, splitsOfSavedBoardPairs, splitsOfSavedShellPairs, splitsWithoutSession, rosterGroupsOf, sessionRosterOf, visibleOrder } from './roster-groups-core.ts';
import type { FocusRailGroup } from './focus-rail-core.ts';
import { arrowStep, decideRowDrop, dropSideOf, foldPressedGroupKey, foldedKeysAfterToggle, memberPaneNamed, railItemsOf, rosterGroupHeaderModel } from './focus-rail-core.ts';
import { flush } from 'solid-js';
import { isLastKnown, remoteRowViewOf } from '../machines/machines-core.ts';
import { canOpenNodeRow, cancelNodeOpening, noteSessionViewed, openNodeRow, openingRowId, reopenNodeSession, rowIdOfSession } from '../machines/node-sessions.ts';
import { isHomeSession } from '../state/session-servers.ts';
import { hideRemoteView, hostRemoteView, onRemoteViewChanged, showRemoteView, shownRemoteView, takeRemoteViewOffScreen } from '../machines/machine-frame-host.ts';
import type { RemoteView } from '../machines/machine-frame-core.ts';
import { addSessionToGroup, createMachinesGroupView, isHomeRow, linkedGrouping, orderedRosterRows } from '../machines/machines-view.ts';
import type { HomeRosterRow, RosterRow } from '../machines/machines-view.ts';
import { onMachinesApplied } from '../state/collections/machines.ts';
import { mountFocusRail } from './FocusRail.tsx';
import type { RailParts, RailRowView } from './FocusRail.tsx';
import { isPhoneLayout } from '../form-factor.ts';
import { mountFocusCenter } from './FocusCenter.tsx';
import { createTerminalKeyBar } from '../phone/terminal-key-bar.ts';
import { mountBoardPaneControls } from './BoardPaneControls.tsx';
import { mountDisplayPane } from './DisplayPane.tsx';
import { displayClosedAtOf, displayOf, onSessionDisplaysApplied } from '../state/collections/session-displays.ts';
import sessionDisplayCloseAction from '../state/actions/session-display-close.ts';
import { onSessionDocsApplied, sessionDocsOf } from '../state/collections/session-docs.ts';
import { paneItemOf } from './display-pane-core.ts';
import { isSameCenterFacts, type FocusCenterFacts } from './focus-center-core.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { playInterfaceSound } from '../interface-sound/interface-sound.ts';
import { flashAttention } from './attention-flash.ts';
import { wireRailResizer } from './rail-resizer.ts';
import { buildAttentionBanner, paintAttentionBanner, pressAttentionBanner, sendAttentionTileToRow, tetherAttentionTile } from './AttentionBanner.tsx';
import type { SessionRowSource, SessionRowSplit, SessionRowView } from '../SessionRow.tsx';
import { reportHeaderError } from '../action-status.ts';
import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import updateSettingsAction from '../state/actions/update-settings.ts';
import { onSettingsPayloadChanged, patchSettingsPayload, settingsPayloadSnapshot } from '../state/collections/settings.ts';
import type { BoardSummary } from '#shared/contracts/whiteboard.ts';
import { boardIdOfGlobal, boardSummariesOf, boardsConnectedTo, connectSessionToBoard, createBoard, detachBoardFromSession, isBoardDeleting, onBoardListChanged, pendingBoardDeleteStartedAt, requestBoardFocus, takeOpenBoardRequest } from '../whiteboard/board-store.ts';
import { markAgentChangeShown, unshownAgentChangeOf } from '../whiteboard/board-agent-change-store.ts';
import type { Pane } from '#shared/contracts/focus-layout.ts';
import { createPaneLayout, type PaneLayout } from './PaneLayout.tsx';
import { isShowingOneSession } from '../embed/embed-frame.ts';
import { registerSessionPages } from '../session-pages/pages.ts';
import type { SessionPageHost } from '../page-registry.ts';
import { closeSessionPage, createSessionPageButtons, openSessionPage, releaseSessionPageHost, setSessionPageHost } from '../page-registry.ts';

type BoardsViewModule = typeof import('../whiteboard/boards-view.ts');

const SESSION_ROW_MIME = 'application/x-glimmervoid-session-row';

interface PlacedRailGroup {
  header: ReturnType<typeof rosterGroupHeaderModel>;
  sessionNodes: RailRowView[];
}

let railEl: HTMLElement | null = null;
let railHostEl: HTMLElement | null = null;
let railHeadEl: HTMLElement | null = null;
let centerEl: HTMLElement | null = null;
let cardSlotEl: HTMLElement | null = null;
let paneLayout: PaneLayout | null = null;
let pageButtons: ReturnType<typeof createSessionPageButtons> | null = null;
const areBoardPaneControlsShown = createSyncedSignal(false);
const displayedSessionId = createSyncedSignal<string | null>(null);
let syncDisplayDocEditor = () => {};
let boardsViewLoad: Promise<BoardsViewModule> | null = null;
let loadedBoardsView: BoardsViewModule | null = null;
let shownBoardKey: string | null = null;
let shownPanesKey: string | null = null;
let centeredBoardId: string | null = null;
let splitBoardBySession: SplitBoardBySession = {};
let splitShellBySession: SplitBoardBySession = {};
let activePane: Pane = 'terminal';
let terminalKeyBar: ReturnType<typeof createTerminalKeyBar> | null = null;
let placedRailGroups: PlacedRailGroup[] = [];
let pressedPane: Pane = 'terminal';
const railGroups = createSyncedSignal<readonly FocusRailGroup<RailRowView>[]>([]);
const isUnsplitOver = createSyncedSignal(false);
const isFoldMotion = createSyncedSignal(false);
let unsplitAfterSessionId: string | null = null;
let emptyEl: HTMLElement | null = null;
const centerFacts = createSyncedSignal<FocusCenterFacts>({ hasCenter: false, hasSessions: false });

let active = false;
let showFocus = () => {};
let arriveInFocus: (() => void) | null = null;
const mergeStatusById = new Map<string, string>();
const pillById = new Map<string, HTMLButtonElement>();
const pillItemById = new Map<string, HTMLElement>();
const rowSourceById = new Map<string, SessionRowSource>();
const railTabStop = createSyncedSignal<string | null>(null);
let lastRailOrder: string[] = [];
let draggedSessionId: string | null = null;
let rosterRowById = new Map<string, HomeRosterRow>();
let rosterGroupKeyBySessionId = new Map<string, string>();

const foldedProjectKeys = new Set(getRailFoldedProjectKeys());
const machinesView = createMachinesGroupView(foldedProjectKeys);
function railVisibleIds() { return visibleOrder(sessionRosterOf(sessionRosterInputs()).sessionGroups, railCollapsed.peek() ? new Set<string>() : foldedProjectKeys, viewedRowId()).filter((id) => sessionUIs.has(id) || canOpenNodeRow(id)); }
function viewedRowId(): string | null { return openingRowId() ?? rowIdOfSession(getFocusedSessionId()); }
function canOpenRow(id: string): boolean { return isSessionShown(id) || canOpenNodeRow(id); }

const FOLD_MOTION_MS = 300;
let foldMotionTimer: ReturnType<typeof setTimeout> | undefined;

function markFoldMotion() {
  isFoldMotion.update(true);
  clearTimeout(foldMotionTimer);
  foldMotionTimer = setTimeout(() => { isFoldMotion.update(false); }, FOLD_MOTION_MS);
}

function toggleProjectFold(projectKey: string) {
  markFoldMotion();
  const nextKeys = foldedKeysAfterToggle(getRailFoldedProjectKeys(), projectKey, foldedProjectKeys.has(projectKey));
  foldedProjectKeys.clear();
  for (const key of nextKeys) foldedProjectKeys.add(key);
  setRailFoldedProjectKeys(nextKeys);
  const visibleIds = railVisibleIds();
  const tabStopId = railTabStop.peek();
  if (tabStopId && !visibleIds.includes(tabStopId)) setRailTabStop(visibleIds[0] ?? null);
  refreshFocusRoster();
}

function setRailTabStop(id: string | null) {
  railTabStop.update(id || null);
  flush();
}

function isRailBoard(board: BoardSummary) {
  return !isBoardDeleting(board.id);
}

function sessionRosterInputs() {
  return {
    rowsInSavedOrder: orderedRosterRows(readSessionRows(sessionName), savedSessionOrder()),
    projectOf: (row: RosterRow) => (isHomeRow(row) ? row.ui.path : null),
    linked: linkedGrouping(),
    boardSplits: currentLiveSplits(),
    shellSplits: currentShellSplits(),
  };
}

export function rosterModel() {
  return rosterGroupsOf({ ...sessionRosterInputs(), boards: boardSummariesOf().filter(isRailBoard) });
}

export type RosterSplits = Pick<ReturnType<typeof rosterModel>, 'boardSplits' | 'shellSplits'>;

function shellMemberOf(id: string, shellSplits: SplitBoardBySession): SessionRowSplit['shell'] {
  const shellId = shellSplits[id] ?? null;
  const shellUi = shellId ? sessionUIs.get(shellId) : undefined;
  return shellId && shellUi ? { id: shellId, title: sessionName(shellUi) } : null;
}

export function splitMembersOf(id: string, splits: RosterSplits, boardTitleById: ReadonlyMap<string, string>): Pick<SessionRowSplit, 'board' | 'shell'> {
  const boardId = splits.boardSplits[id] ?? null;
  const boardTitle = boardId ? boardTitleById.get(boardId) ?? null : null;
  return {
    board: boardId && boardTitle !== null ? { id: boardId, title: boardTitle } : null,
    shell: shellMemberOf(id, splits.shellSplits),
  };
}

function unsplitAfterViewOf(sessionNodes: readonly RailRowView[]): RailRowView | null {
  return sessionNodes.find((view) => view.variant === 'session' && view.source.sessionId === unsplitAfterSessionId) ?? null;
}

function publishRail() {
  railGroups.update(placedRailGroups.map(({ header, sessionNodes }) => ({
    ...header,
    items: railItemsOf(sessionNodes, unsplitAfterViewOf(sessionNodes)),
  })));
  flush();
}

function repaintRailSplits() {
  const shellSplits = currentShellSplits();
  placedRailGroups = placedRailGroups.map((group) => ({ ...group, sessionNodes: group.sessionNodes.map((view) => withFreshSplit(view, shellSplits)) }));
  publishRail();
}

function withFreshSplit(view: RailRowView, shellSplits: SplitBoardBySession): RailRowView {
  if (view.variant !== 'session') return view;
  return { ...view, split: railSplitOf(view.source.sessionId, shellSplits) };
}

function pressRailRow(view: SessionRowView, event: MouseEvent) {
  if (view.variant === 'session') onPillPick(view.source.sessionId, memberPaneOf(event.target));
}

function removeRailRow(view: SessionRowView) {
  if (view.variant === 'session') requestSessionRemoval(view.source.sessionId);
}

function undoRailRowRemoval(view: SessionRowView) {
  if (view.variant === 'session') undoPendingClose(view.source.sessionId);
}

export function isFocusActive() { return active; }

function isRailShown() { return active || !isPhoneLayout(); }

function inFocus(arrive: () => void) {
  if (active) {
    arrive();
    return;
  }
  arriveInFocus = arrive;
  try {
    showFocus();
  } finally {
    arriveInFocus = null;
  }
}

export function getFocusedSessionId() { return uiState.snapshot().focusedSessionId; }

interface FocusViewMount {
  railHost: HTMLElement | null;
  center: HTMLElement | null;
  resizer: HTMLElement | null;
  railParts: RailParts;
  showFocus: () => void;
}

export function mountFocusView({ railHost, center, resizer, railParts, showFocus: showFocusView }: FocusViewMount) {
  showFocus = showFocusView;
  railHostEl = railHost;
  centerEl = center;
  if (!railHost || !center) return;

  railHeadEl = buildAttentionBanner({
    onJump: focusNextAttention,
    rowFor: pillOfSession,
  }, buildNextAttentionKeys());

  mountFocusRail(railHost, {
    parts: railParts,
    head: railHeadEl,
    keyShortcuts: railAriaKeyShortcuts(SHORTCUT_PLATFORM),
    railRef: (rail) => { railEl = rail; },
    events: {
      onAdd: addSessionToGroup,
      onToggleCollapsed: toggleRailCollapsed,
      onMouseDown: (event) => { pressedPane = memberPaneOf(event.target); },
      onPointerOver: (event) => tetherRowOf(event.target, event.relatedTarget, true),
      onPointerOut: (event) => tetherRowOf(event.target, event.relatedTarget, false),
      onDragStart: onRowDragStart,
      onDragEnd: onRowDragEnd,
      onDragOver: onRowDragOver,
      onDragLeave: onRowDragLeave,
      onDrop: onRowDrop,
      onRailClick,
      onRailKeyDown,
      onRailDragOver,
      onRailDrop,
    },
    rows: {
      onPress: pressRailRow,
      onRemove: removeRailRow,
      onUndoRemove: undoRailRowRemoval,
      onPressRemote: (rowId) => onPillPick(rowId),
      onRowMounted: (sessionId, row) => { pillById.set(sessionId, row); },
      onItemMounted: (sessionId, item) => { pillItemById.set(sessionId, item); },
    },
  }, railGroups.read, machinesView.read, isUnsplitOver.read, railTabStop.read, isFoldMotion.read, railCollapsed.read);
  paintRailCollapsed();
  wireRailResizer(resizer, railHost.querySelector<HTMLElement>('.rail'), railHost);

  paneLayout = createPaneLayout();
  cardSlotEl = paneLayout.windowOf('terminal').body;
  paneLayout.windowOf('board').body.tabIndex = -1;
  paneLayout.onPaneDrag(paintUnsplitSlot);
  paneLayout.onPaneFocus(notePaneFocused);
  paneLayout.acceptOutsideDrops({ paneOfDrag: shellPaneOfDrag, onDrop: dropDraggedShellOnFocused });
  registerSessionPages();
  pageButtons = createSessionPageButtons({ style: 'header' });
  paneLayout.windowOf('terminal').trailSlot.append(pageButtons.element);
  mountBoardPaneControls(paneLayout.windowOf('board').leadSlot, areBoardPaneControlsShown.read, { onHide: minimizeFocusedBoard });
  syncDisplayDocEditor = mountDisplayPane(paneLayout.windowOf('display'), displayedSessionId.read, { onClose: closeFocusedDisplay }).syncDocEditor;
  mountFocusCenter(center, paneLayout.element, centerFacts.read, (empty) => { emptyEl = empty; });
  onBoardListChanged(followBoardList);
}

function followBoardList() {
  const wasBoardCentered = centeredBoardId !== null;
  refreshFocusRoster();
  if (wasBoardCentered && centeredBoardId === null) restoreFocusedSession();
}

onMachinesApplied(() => refreshFocusRoster(new Set()));
onRemoteViewChanged(() => {
  if (!active) return;
  restoreFocusedSession();
  refreshFocusRoster();
});
onBoardListChanged(() => saveSplits(splitsOfBoards(splitBoardBySession, boardSummariesOf())));

function isLiveSession(sessionId: string) {
  return sessionUIs.has(sessionId);
}

function saveSplits(nextSplits: SplitBoardBySession) {
  if (nextSplits === splitBoardBySession) return;
  splitBoardBySession = nextSplits;
  void updateSettingsAction({ settings: { splitBoards: savedBoardPairsOf(nextSplits) } });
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
  void updateSettingsAction({ settings: { splitShells: savedShellPairsOf(nextSplits) } });
}

function isEmptySplits(splits: SplitBoardBySession) {
  return Object.keys(splits).length === 0;
}

let localSplitsBeingSaved: { boards: SplitBoardBySession; shells: SplitBoardBySession } | null = null;

function readSavedSplits() {
  const settings = settingsPayloadSnapshot();
  if (Object.keys(settings).length === 0) return;
  splitBoardBySession = splitsOfSavedBoardPairs(settings.splitBoards);
  splitShellBySession = splitsOfSavedShellPairs(settings.splitShells);
  if (localSplitsBeingSaved) return;
  const localSplits = splitsSavedInThisBrowser();
  const boardsToCarry = isEmptySplits(splitBoardBySession) ? localSplits.boards : {};
  const shellsToCarry = isEmptySplits(splitShellBySession) ? localSplits.shells : {};
  if (isEmptySplits(boardsToCarry) && isEmptySplits(shellsToCarry)) {
    forgetSplitsSavedInThisBrowser();
    return;
  }
  localSplitsBeingSaved = { boards: boardsToCarry, shells: shellsToCarry };
  void saveLocalSplits(localSplitsBeingSaved);
}

async function saveLocalSplits(localSplits: { boards: SplitBoardBySession; shells: SplitBoardBySession }) {
  const settings = {
    ...(isEmptySplits(localSplits.boards) ? {} : { splitBoards: savedBoardPairsOf(localSplits.boards) }),
    ...(isEmptySplits(localSplits.shells) ? {} : { splitShells: savedShellPairsOf(localSplits.shells) }),
  };
  const saveResult = await updateSettingsAction({ settings });
  localSplitsBeingSaved = null;
  if (saveResult.ok) forgetSplitsSavedInThisBrowser();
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
  if (!shellId || !hostId || shellId === hostId || !isHomeSession(hostId) || currentLiveSplits()[shellId]) return false;
  return isShellSession(shellId) && !isShellSession(hostId) && isSessionShown(shellId) && isSessionShown(hostId);
}

function attachShell(hostId: string, shellId: string) {
  saveShellSplits(openSplit(closeSplit(splitShellBySession, shellId), hostId, shellId));
}

function detachShell(hostId: string) {
  saveShellSplits(closeSplit(splitShellBySession, hostId));
}

function sessionIdOfActiveTerminal(): string | null {
  if (centeredBoardId) return null;
  const centeredId = getFocusedSessionId();
  return activePane === 'shell' ? splitShellIdOf(centeredId) ?? centeredId : centeredId;
}

function notePaneFocused(pane: Pane) {
  if (pane === activePane) return;
  activePane = pane;
  terminalKeyBar?.syncKeyboardOpen();
  repaintRailSplits();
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
  const nextAfterSessionId = detachablePaneDragged() && focusedId && pillById.has(focusedId) ? focusedId : null;
  if (!nextAfterSessionId) isUnsplitOver.update(false);
  if (nextAfterSessionId === unsplitAfterSessionId) return;
  unsplitAfterSessionId = nextAfterSessionId;
  publishRail();
}

function isUnsplitDrag() {
  return detachablePaneDragged() !== null && unsplitAfterSessionId !== null;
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
setKeyClaimTest('shell-focus', () => focusedSessionWithShell() !== null);

function focusedSessionWithShell(): string | null {
  const focusedId = getFocusedSessionId();
  if (!active || !focusedId || centeredBoardId) return null;
  return splitShellIdOf(focusedId) ? focusedId : null;
}

function sessionPanesOf(sessionId: string): Pane[] {
  const boardPanes: Pane[] = splitBoardIdOf(sessionId) ? ['board'] : [];
  const shellPanes: Pane[] = splitShellIdOf(sessionId) ? ['shell'] : [];
  const displayPanes: Pane[] = isDisplayShown(sessionId) ? ['display'] : [];
  return ['terminal', ...boardPanes, ...displayPanes, ...shellPanes];
}

function shownDisplayItemOf(sessionId: string) {
  return paneItemOf(displayOf(sessionId), sessionDocsOf(sessionId), displayClosedAtOf(sessionId));
}

function isDisplayShown(sessionId: string): boolean {
  return shownDisplayItemOf(sessionId) !== null;
}

function closeFocusedDisplay() {
  const sessionId = getFocusedSessionId();
  if (!sessionId) return;
  const shownItem = shownDisplayItemOf(sessionId);
  if (shownItem) void sessionDisplayCloseAction({ sessionId, shownAt: shownItem.at });
  if (activePane === 'display') activePane = 'terminal';
  refreshFocusRoster();
  focusSessionInputAfterSettle(sessionUIs.get(sessionId), sessionId);
}

function noteDisplayMessage() {
  if (!active) return;
  refreshFocusRoster();
  syncDisplayDocEditor();
}

onSessionDisplaysApplied(noteDisplayMessage);
onSessionDocsApplied(noteDisplayMessage);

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
  requestBoardFocus({ boardId, boxes: unshownChange.change.boxes });
}

export function showFocusedBoardChange(): boolean {
  const target = boardChangeToShowOf(getFocusedSessionId());
  if (!target) return false;
  frameUnshownAgentChange(target.sessionId, target.boardId);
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

const GLOBAL_BOARD_TITLE = 'Board';

async function openGlobalBoard() {
  const boardId = boardIdOfGlobal();
  if (boardId !== null) {
    inFocus(() => openBoardBesideFocusedSession(boardId));
    return;
  }
  if (!active) showFocus();
  const created = await createBoard(GLOBAL_BOARD_TITLE);
  if (!created.ok) {
    reportHeaderError({ source: 'Board', message: created.error });
    return;
  }
  openBoardBesideFocusedSession(created.boardId);
}

export const globalBoardToggle = createSyncedSignal<'idle' | 'pressed'>('idle');

function isGlobalBoardOpen(): boolean {
  const boardId = boardIdOfGlobal();
  if (!active || boardId === null) return false;
  return boardId === (centeredBoardId ?? splitBoardIdOf(getFocusedSessionId()));
}

export async function toggleGlobalBoard() {
  if (isGlobalBoardOpen()) {
    closeOpenBoard();
    return;
  }
  await openGlobalBoard();
}

function openBoardBesideFocusedSession(boardId: string) {
  if (!active) return;
  restoreFocusedSession();
  const focusedId = getFocusedSessionId();
  if (!focusedId || !isHomeSession(focusedId)) {
    centerBoard(boardId);
    return;
  }
  openOperatorSplit(focusedId, boardId);
  refreshFocusRoster();
}

function closeOpenBoard() {
  if (centeredBoardId === null) {
    minimizeFocusedBoard();
    return;
  }
  centeredBoardId = null;
  refreshFocusRoster();
  restoreFocusedSession();
}

function closeOperatorSplit(sessionId: string) {
  const closedBoardId = splitBoardBySession[sessionId];
  saveSplits(closeSplit(splitBoardBySession, sessionId));
  if (closedBoardId) detachBoardFromSession(closedBoardId, sessionId).then(reportBoardAttachmentRefusal);
}

function reportBoardAttachmentRefusal(outcome: Awaited<ReturnType<typeof connectSessionToBoard>>) {
  if (!outcome.ok) reportToServerLog('focus', `changing the board beside a session failed: ${outcome.error}`);
}

const railCollapsed = createSyncedSignal(isRailCollapsed());

function paintRailCollapsed() {
  railHostEl?.closest('.app-body')?.toggleAttribute('data-rail-collapsed', railCollapsed.peek());
}

export function toggleRailCollapsed() {
  const isCollapsed = !railCollapsed.peek();
  playInterfaceSound(isCollapsed ? 'doorClose' : 'doorOpen');
  setRailCollapsed(isCollapsed);
  railCollapsed.update(isCollapsed);
  paintRailCollapsed();
}

function onRailClick(event: MouseEvent) {
  const pressedGroupKey = foldPressedGroupKey(event.target);
  if (pressedGroupKey) toggleProjectFold(pressedGroupKey);
}

function onRailKeyDown(e: KeyboardEvent) {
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
  const tabStopId = railTabStop.peek();
  const currentRow = rows.find((row) => row === e.target) ?? (tabStopId ? pillById.get(tabStopId) : null);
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
  const rows = [...railEl.querySelectorAll<HTMLElement>('button.session-row[data-id]')];
  return railCollapsed.peek() ? rows : rows.filter((row) => !row.closest('.focus-rail-list[data-folded="true"] > :not([data-viewed="true"])'));
}

function pillOfSession(sessionId: string) {
  return pillById.get(hostSessionOfShell(sessionId) ?? sessionId);
}

function savedSessionOrder(): string[] {
  return sessionOrderOf(settingsPayloadSnapshot());
}

export function forgetSessionInSavedOrder(sessionId: string) {
  if (Object.keys(settingsPayloadSnapshot()).length === 0) return;
  splitBoardBySession = splitsWithoutSession(splitBoardBySession, sessionId);
  splitShellBySession = splitsWithoutSession(splitShellBySession, sessionId);
  patchSettingsPayload({
    sessionOrder: savedSessionOrder().filter((id) => id !== sessionId),
    splitBoards: savedBoardPairsOf(splitBoardBySession),
    splitShells: savedShellPairsOf(splitShellBySession),
  });
}

export function saveSessionOrder(nextSessionOrder: string[], repaint: () => void) {
  void updateSettingsAction({ settings: { sessionOrder: nextSessionOrder } }).then(() => {
    repaint();
  });
  repaint();
}

onSettingsPayloadChanged(() => {
  readSavedSplits();
  refreshFocusRoster();
});

function memberPaneOf(target: EventTarget | null): Pane {
  return memberPaneNamed(target instanceof Element ? target.closest<HTMLElement>('[data-member]')?.dataset.member : undefined);
}

function rowPartsOf(target: EventTarget | null) {
  if (!(target instanceof Element)) return null;
  const item = target.closest<HTMLElement>('.session-row-item');
  const row = item?.querySelector<HTMLElement>(':scope > .session-row');
  if (!item || !row) return null;
  return { item, row, isInRow: row.contains(target), sessionId: row.dataset.id ?? null };
}

function tetherRowOf(target: EventTarget | null, relatedTarget: EventTarget | null, isEntering: boolean) {
  const parts = rowPartsOf(target);
  if (!railHeadEl || !parts?.isInRow || !parts.sessionId) return;
  if (relatedTarget instanceof Node && parts.row.contains(relatedTarget)) return;
  tetherAttentionTile(railHeadEl, isEntering ? parts.sessionId : null);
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
  inFocus(() => focusSession(sessionId));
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
  return canDropRow(draggedRow, targetRow, (row) => rosterGroupKeyBySessionId.get(row.id) ?? '', rosterGroupKeyBySessionId);
}

function railRowsInRailOrder() {
  return lastRailOrder.flatMap((id) => rosterRowById.get(id) ?? []);
}

function clearSessionDropMarker() {
  for (const marked of railEl?.querySelectorAll<HTMLElement>('.session-row-item[data-drop-target]') ?? []) delete marked.dataset.dropTarget;
}

function markSessionDrop(targetId: string, side: 'before' | 'after') {
  const anchorItem = pillItemById.get(dropAnchorId(railRowsInRailOrder(), targetId, side));
  if (anchorItem?.dataset.dropTarget === side) return;
  clearSessionDropMarker();
  if (anchorItem) anchorItem.dataset.dropTarget = side;
}

function onRowDragStart(event: DragEvent) {
  const parts = rowPartsOf(event.target);
  if (!parts?.isInRow) return;
  if (!parts.sessionId) return;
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
  if (drop.kind === 'none') return;
  event.preventDefault();
  const droppedId = draggedSessionId;
  draggedSessionId = null;
  if (drop.kind === 'attach-shell') splitSessionWithShell(sessionId, drop.shellId);
  if (drop.kind === 'reorder' && droppedId) saveSessionOrder(sessionOrderAfterDrop(railRowsInRailOrder(), savedSessionOrder(), droppedId, sessionId, dropSideOf(item.getBoundingClientRect(), event.clientY)), refreshFocusRoster);
}

function onPillPick(id: string, pane: Pane = 'terminal') {
  inFocus(() => centerPickedSession(id, pane));
}

function centerPickedSession(id: string, pane: Pane) {
  if (openNodeRow(id)) return;
  const ui = requestSessionOpen(id);
  if (!ui) return;
  const previousFocusedId = getFocusedSessionId();
  activePane = pickablePaneOf(id, pane);
  focusSession(id);
  if (previousFocusedId === getFocusedSessionId()) repaintRailSplits();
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
  if (!openNodeRow(id)) centerOpenedSession(id, { takesFocus: true });
}

function centerOpenedSession(id: string, { takesFocus }: { takesFocus: boolean }) {
  const ui = requestSessionOpen(id);
  if (!ui) return;
  focusSession(id);
  if (takesFocus) focusSessionInputAfterSettle(ui, id);
}

function railSplitOf(id: string, shellSplits: SplitBoardBySession): SessionRowSplit {
  const shell = shellMemberOf(id, shellSplits);
  return { board: null, shell, activePane: id === getFocusedSessionId() && shell !== null ? activePane : null };
}

function rowSourceOf({ id, ui, state, name }: HomeRosterRow, attentionPosition: number | null): SessionRowSource {
  const mergeStatus = mergeStatusById.get(id) || 'none';
  return { variant: 'session', sessionId: id, ui, state, name: name ?? '', mergeStatus: mergeStatus === 'none' ? '' : mergeStatus, attentionPosition };
}

function renderPillActivity(ui: SessionUi, kind: ActivityRenderKind) {
  if (!isRailShown()) return;
  const id = ui?.card?.dataset.id;
  const pill = id ? pillById.get(id) : null;
  if (!pill) return;
  if (kind === 'flag') {
    pill.dataset.activity = ui._activity || '';
    return;
  }
  pulseActivityGlyph(pill.querySelector<HTMLElement>('.session-row-glyph') ?? undefined);
}
addActivityRenderer(renderPillActivity);

onLiveSessionTick((id, ui) => {
  if (!isRailShown()) return;
  const pill = pillById.get(id);
  const elapsed = pill?.querySelector<HTMLElement>('.session-row-elapsed');
  if (elapsed) writeTextIfChanged(elapsed, sessionElapsedText(ui));
});

const paintedAttentionPositionById = new Map<string, number | null>();

function forgetRowsNotIn(listedIds: ReadonlySet<string>) {
  for (const id of new Set([...rowSourceById.keys(), ...pillById.keys()])) {
    if (listedIds.has(id)) continue;
    rowSourceById.delete(id);
    pillById.delete(id);
    pillItemById.delete(id);
    paintedAttentionPositionById.delete(id);
    if (id === railTabStop.peek()) railTabStop.update(null);
  }
}

export function refreshFocusRoster(dirtySessionIds?: ReadonlySet<string>) {
  if (!railEl || !isRailShown()) return;
  const roster = sessionRosterOf(sessionRosterInputs());
  rosterRowById = new Map(roster.order.filter(isHomeRow).map((row) => [row.id, row]));
  rosterGroupKeyBySessionId = roster.groupKeyBySessionId;
  const boardSummaries = boardSummariesOf();
  if (centeredBoardId && !boardSummaries.some((summary) => summary.id === centeredBoardId)) centeredBoardId = null;
  const seen = new Set<string>();
  const homeRows = roster.rowsInSavedOrder.filter(isHomeRow);
  const attentionTiles = orderAttentionLine(roster.rowsInSavedOrder, viewedRowId());
  const attentionPositionById = new Map(attentionTiles.map(({ id }, index) => [id, index + 1]));

  const focusedSessionId = getFocusedSessionId();
  const viewedId = viewedRowId();
  const paintRows = (rows: RosterRow[]) => rows.map((row): RailRowView => {
    if (!isHomeRow(row)) {
      if (!isLastKnown(row.mark)) seen.add(row.id);
      return remoteRowViewOf(row, roster.isOwnedRow(row), row.id === viewedId);
    }
    const { id } = row;
    seen.add(id);
    const attentionPosition = attentionPositionById.get(id) ?? null;
    const previousSource = rowSourceById.get(id);
    const isPaintNeeded = !previousSource || !dirtySessionIds || dirtySessionIds.has(id) || paintedAttentionPositionById.get(id) !== attentionPosition;
    const source = isPaintNeeded || !previousSource ? rowSourceOf(row, attentionPosition) : previousSource;
    rowSourceById.set(id, source);
    paintedAttentionPositionById.set(id, attentionPosition);
    return { variant: 'session', key: `session:${id}`, source, isOwned: roster.isOwnedRow(row), isFocused: id === focusedSessionId, rail: { isViewed: id === focusedSessionId }, split: railSplitOf(id, roster.shellSplits) };
  });

  machinesView.refresh();
  globalBoardToggle.update(isGlobalBoardOpen() ? 'pressed' : 'idle');
  placedRailGroups = roster.sessionGroups.groups.map((group) => ({
    header: rosterGroupHeaderModel(group, { isFolded: foldedProjectKeys.has(group.key), hasWaitingSession: countAttentionByKind(group.rows).waitingCount > 0 }),
    sessionNodes: paintRows(group.rows),
  }));
  forgetRowsNotIn(seen);

  for (const id of [...mergeStatusById.keys()]) {
    if (!sessionUIs.has(id)) mergeStatusById.delete(id);
  }

  publishRail();

  const previousRailOrder = lastRailOrder;
  lastRailOrder = visibleOrder(roster.sessionGroups).filter((id) => sessionUIs.has(id) || canOpenNodeRow(id));
  if (railHeadEl) paintAttentionBanner(railHeadEl, countAttentionByKind(roster.rowsInSavedOrder), attentionTiles);
  if (!active) {
    if (!railTabStop.peek()) setRailTabStop(railVisibleIds()[0] ?? null);
    return;
  }
  if (!railTabStop.peek() && viewedId !== null && seen.has(viewedId)) setRailTabStop(viewedId);

  const staleFocusedId = getFocusedSessionId();
  if (staleFocusedId && !isSessionShown(staleFocusedId)) {
    const staleRowId = rowIdOfSession(staleFocusedId) ?? staleFocusedId;
    closeSessionPage();
    uiState.dispatch('focusSession', null);
    railTabStop.update(null);
    const neighborId = isShowingOneSession() ? null : pickNeighborOfRemoved(previousRailOrder, staleRowId, isSessionShown, lastRailOrder);
    if (neighborId) {
      const wasTerminalFocusLost = !document.activeElement || document.activeElement === document.body;
      focusSession(neighborId);
      if (wasTerminalFocusLost) focusSessionInputAfterSettle(sessionUIs.get(neighborId), neighborId);
      return;
    }
  }

  updateCenter(homeRows.length > 0);
  const centeredId = getFocusedSessionId();
  const ui = centeredId ? sessionUIs.get(centeredId) : undefined;
  const isNewlyCentered = centeredId !== null && ui !== undefined && ui.card.parentElement !== cardSlotEl;
  if (isNewlyCentered) closeSessionPage();
  paintBoardPane();
  if (isNewlyCentered) borrowToCenter(ui, centeredId);
  paintShellPane(centeredBoardId ? null : centeredId);
  pageButtons?.showSession(centeredBoardId ? null : centeredId);
  paintUnsplitSlot();
  paintTerminalKeyBar();
}

function mountTerminalKeyBar() {
  if (isPhoneLayout() || !centerEl || !cardSlotEl || !paneLayout) return null;
  const keyBar = createTerminalKeyBar(sessionIdOfActiveTerminal);
  keyBar.listenIn(cardSlotEl);
  keyBar.listenIn(paneLayout.windowOf('shell').body);
  centerEl.append(keyBar.element);
  return keyBar;
}

function paintTerminalKeyBar() {
  terminalKeyBar ??= mountTerminalKeyBar();
  if (!terminalKeyBar) return;
  terminalKeyBar.element.hidden = sessionIdOfActiveTerminal() === null;
  terminalKeyBar.syncKeyboardOpen();
}

function connectedSessionNameOf(board: BoardSummary) {
  const connectedUi = board.connectedSessionIds.map((sessionId) => sessionUIs.get(sessionId)).find((ui) => ui !== undefined);
  return connectedUi ? sessionName(connectedUi) : null;
}

export function boardRowOf(board: BoardSummary, isViewed: boolean): SessionRowView {
  return { variant: 'board', key: `board:${board.id}`, boardId: board.id, title: board.title, connectedSessionName: connectedSessionNameOf(board), deleteStartedAt: pendingBoardDeleteStartedAt(board.id), isFocused: isViewed, isViewed };
}

function centerBoard(boardId: string) {
  if (!active) return;
  releaseCenter();
  hideRemoteView();
  cancelNodeOpening();
  centeredBoardId = boardId;
  setRailTabStop(null);
  refreshFocusRoster();
}

export function centerRemoteView(view: RemoteView, { takesFocus } = { takesFocus: true }) {
  inFocus(() => {
    releaseCenter();
    centeredBoardId = null;
    showRemoteView(view, { takesFocus });
    setRailTabStop(null);
    refreshFocusRoster();
  });
}

export function centerNodeSession(id: string, focus: { takesFocus: boolean }) {
  inFocus(() => centerOpenedSession(id, focus));
}

function attentionLine() {
  return orderAttentionLine(orderedRosterRows(readSessionRows(sessionName), savedSessionOrder()), viewedRowId());
}

export function focusNextAttention() {
  if (!active) {
    inFocus(arriveAtNextAttention);
    return;
  }
  if (railHeadEl) pressAttentionBanner(railHeadEl);
  const nextId = attentionLine()[0]?.id;
  if (nextId) openAttentionSession(nextId);
}

function arriveAtNextAttention() {
  focusNextAttention();
  restoreFocusedSession();
}

function openAttentionSession(id: string) {
  if (!active) return;
  requestSessionOpen(id);
  pillOfSession(id)?.scrollIntoView({ block: 'nearest' });
  if (railHeadEl) sendAttentionTileToRow(railHeadEl, id, () => flashAttention({ row: pillOfSession(id), item: pillItemById.get(hostSessionOfShell(id) ?? id), card: sessionUIs.get(id)?.card }));
  if (openNodeRow(id)) return;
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

function minimizeFocusedBoard() {
  const sessionId = getFocusedSessionId();
  if (!sessionId || !splitBoardIdOf(sessionId)) return;
  activePane = 'terminal';
  saveSplits(closeSplit(splitBoardBySession, sessionId));
  refreshFocusRoster();
  focusSessionInputAfterSettle(sessionUIs.get(sessionId), sessionId);
}

function paintBoardPane() {
  areBoardPaneControlsShown.update(centeredBoardId === null);
  if (centeredBoardId) {
    showPanes(['board']);
    showBoard(null, centeredBoardId);
    return;
  }
  const centeredId = getFocusedSessionId();
  const boardId = splitBoardIdOf(centeredId);
  displayedSessionId.update(centeredId);
  syncDisplayDocEditor();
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
  boardsView.placeBoardTitle(paneLayout.windowOf('board').titleSlot, sessionId !== null);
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
  markSessionSeen(id);
  selectSession(id);
  noteSessionViewed(id);
  const previousFocusedId = getFocusedSessionId();
  if (id === previousFocusedId) return;
  releaseCenter();
  hideRemoteView();
  centeredBoardId = null;
  uiState.dispatch('focusSession', id);
  railTabStop.update(rowIdOfSession(id));
  refreshFocusRoster(new Set(previousFocusedId ? [previousFocusedId, id] : [id]));
}

function updateCenter(hasSessions: boolean) {
  if (!emptyEl) return;
  const centeredId = getFocusedSessionId();
  const isRemoteShown = shownRemoteView() !== null;
  const nextFacts = { hasCenter: isRemoteShown || Boolean(centeredBoardId) || Boolean(centeredId && sessionUIs.has(centeredId)), hasSessions };
  centerFacts.update((previous) => (isSameCenterFacts(previous, nextFacts) ? previous : nextFacts));
  flush();
  if (paneLayout) writeHiddenIfChanged(paneLayout.element, isRemoteShown || !nextFacts.hasCenter);
  showFirstRunChecklist(emptyEl, !nextFacts.hasSessions);
}

export function setFocusMergeStatus(id: unknown, mergeStatus: unknown) {
  mergeStatusById.set(sessionIdOf(id), typeof mergeStatus === 'string' && mergeStatus ? mergeStatus : 'none');
  refreshFocusRoster();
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
  const id = railVisibleIds()[n - 1];
  if (id && canOpenRow(id)) onPillPick(id);
}

export function focusAdjacentInRail(dir: number) {
  if (!active) showFocus();
  const tabStopId = railTabStop.peek();
  const cyclableIds = railVisibleIds().filter((railId) => railId === tabStopId || canOpenRow(railId));
  const id = pickAdjacent(cyclableIds, tabStopId, dir);
  if (id == null || !canOpenRow(id)) return;
  onPillCycle(id);
  pillById.get(id)?.scrollIntoView({ block: 'nearest' });
}

function unfoldProjectOf(sessionId: string) {
  const projectKey = rosterGroupKeyBySessionId.get(sessionId);
  if (projectKey && foldedProjectKeys.has(projectKey)) toggleProjectFold(projectKey);
}

export function aimedSessionInRail(): string | null {
  return railEl?.hasAttribute('data-aiming') ? railTabStop.peek() : null;
}

export function roomInRail(fromId: string | null): { above: number; below: number } {
  const shownIds = railVisibleIds().filter(canOpenRow);
  const fromIndex = fromId === null ? -1 : shownIds.indexOf(fromId);
  return fromIndex < 0 ? { above: 0, below: 0 } : { above: fromIndex, below: shownIds.length - 1 - fromIndex };
}

export function leanAimInRail(lean: number) {
  railEl?.style.setProperty('--aim-lean', lean.toFixed(2));
}

export function aimInRail(fromId: string | null, step: number): string | null {
  if (!active) showFocus();
  if (fromId !== null) unfoldProjectOf(fromId);
  const shownIds = railVisibleIds().filter(canOpenRow);
  const startId = fromId ?? viewedRowId() ?? shownIds[0];
  if (!startId || !shownIds.includes(startId)) return null;
  const aimedIndex = Math.min(Math.max(shownIds.indexOf(startId) + step, 0), shownIds.length - 1);
  const aimedId = shownIds[aimedIndex];
  railEl?.toggleAttribute('data-aiming', true);
  setRailTabStop(aimedId);
  pillById.get(aimedId)?.scrollIntoView({ block: 'nearest' });
  return aimedId;
}

export function stopAimingInRail() {
  railEl?.toggleAttribute('data-aiming', false);
  railEl?.style.removeProperty('--aim-lean');
  setRailTabStop(viewedRowId());
}

export function openAimedSession(sessionId: string) {
  stopAimingInRail();
  if (canOpenRow(sessionId)) onPillPick(sessionId);
}

window.addEventListener('focus', () => {
  const centeredId = getFocusedSessionId();
  if (active && centeredId) markSessionSeen(centeredId);
});

export function activateFocusView() {
  if (!railEl) return;
  active = true;
  setSessionPageHost(focusPageHost);
  if (centerEl) hostRemoteView(centerEl);

  releaseCenter();
  railTabStop.update(null);
  refreshFocusRoster();
  if (arriveInFocus) {
    arriveInFocus();
    return;
  }
  restoreFocusedSession();
}

export function restoreFocusedSession() {
  if (!active || getFocusedSessionId() || centeredBoardId || shownRemoteView() || reopenNodeSession()) return;
  const id = getRestorableSessionId();
  if (!id) return;
  focusSession(id);
}

export function deactivateFocusView() {
  if (!active) return;
  releaseCenter();
  cancelNodeOpening();
  takeRemoteViewOffScreen();
  releaseSessionPageHost(focusPageHost);
  railTabStop.update(null);
  active = false;
  refreshFocusRoster();
}
