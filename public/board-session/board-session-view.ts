import './board-session.css';
import { watchCollection } from '../state/define-collection.ts';
import { branchParentIdOf } from '#shared/parent-link.ts';
import { chatPhaseOf, shownChatPhaseOf } from '../chat/chat-activity-core.ts';
import type { ActivityBeat, ChatPhase } from '../chat/chat-activity-core.ts';
import { createChatFeed } from '../chat/chat-feed.ts';
import type { ChatFeed } from '../chat/chat-feed.ts';
import { reportStudioShown, sendControlRequest } from '../control-ws.ts';
import { clock } from '#shared/clock.ts';
import { sessionAccountIdOf, sessionModelSelectionOf, sessionWorkingDirectoryOf } from '../session-card/card-model.ts';
import { accountPlanLimitsOf, planLimitsOf, sessionCostOf, sessionMeterOf } from '../usage/usage-store.ts';
import { sessionName, sessionUIs } from '../session-card/card-registry.ts';
import { loadResumeDialog } from '../session-card/deferred-loads.ts';
import { isModalOpen } from '../ui/modal-state.ts';
import type { ViewModule } from '../view-registry-core.ts';
import type { Camera } from '../whiteboard/board-gl-renderer.ts';
import { boundsOfHostBox, glideHostTo, leaveBoardHost, mountBoardHost, paintBoard, placeBoardTitle, reopenSelectedBoard, showBoardBeside } from '../whiteboard/boards-view.ts';
import type { BoardHostGuest, GuestFirstView } from '../whiteboard/boards-view.ts';
import { boardSummariesOf, onBoardListChanged } from '../whiteboard/board-store.ts';
import { dismissAgentChange, markAgentChangeShown, onAgentChange, ringAgentChange, tiledBoardOf } from '../whiteboard/board-tile-store.ts';
import type { AgentChip } from '../whiteboard/board-tile-store.ts';
import { SHOWN_BOX_ID_RE } from '#shared/whiteboard-constants.ts';
import { onBoardSessionStatusChanged, onBoardSessionTraceChanged } from './board-session-signals.ts';
import { firstViewCamera, readableFloorScale, viewMovedToShow } from './board-session-core.ts';
import { unionOf } from '#shared/whiteboard-route-core.ts';
import type { Rect } from '#shared/whiteboard-layout-core.ts';
import type { TraceRecord } from '#shared/contracts/trace.ts';
import { mountDockIsland } from './Dock.tsx';
import { NO_PRESENCE, foldPresence, presencePathsOf, shownBoundsOfBoard, shownIdOfBoard, shownMapBoundsOfBoard } from './presence-core.ts';
import type { Presence } from './presence-core.ts';
import { asksOfSessions, createAskCards } from './ask-card.ts';
import { createChangesPeek } from './ChangesPeek.tsx';
import { createDiffPanel } from './StudioDiffPanel.tsx';
import { createStudioGuide } from './StudioGuide.tsx';
import type { StudioGuideHandle } from './StudioGuide.tsx';
import type { StudioMapState } from './studio-guide-core.ts';
import type { ChangesPeekHandle } from './ChangesPeek.tsx';
import type { DiffPanelHandle } from './StudioDiffPanel.tsx';
import { onReviewChange, reloadReview, reviewOf } from '../review/review-store.ts';
import type { AskCards } from './ask-card.ts';
import { createAgentMarks } from './AgentMarks.tsx';
import type { AgentMarksHandle } from './AgentMarks.tsx';
import { restPointAbove, rosterOf, sessionStateOf, shownTintsOf, tierByBoxIdOf } from './agent-marks-core.ts';
import type { AgentRow, AgentSource, MessageSender } from './agent-marks-core.ts';
import { NO_WIRE_GRAPH } from '../whiteboard/wire-paths-core.ts';
import { mountInspectorIsland } from './Inspector.tsx';
import type { InspectorHandle, InspectorModel } from './Inspector.tsx';
import { PICK_AGENT_TEXT, branchIdOfStepBox, inspectorViewOf, selectedAgentIdIn } from './inspector-core.ts';
import type { AgentMessage, InspectorFacts, InspectorPresence } from './inspector-core.ts';
import { openSwitchAccountDialog } from '../session-card/card-account.ts';
import { planVendorOfAgent, railFieldsOf } from '../chat/status-rail-core.ts';
import type { RailField } from '../chat/status-rail-core.ts';
import { chatOutboxEntriesOf, watchChatOutbox } from '../state/collections/chat-outbox.ts';
import { WAIT_ELSEWHERE_PROMPT_KINDS, STATES } from '#shared/states.ts';
import { queuedStatusOf } from '../state/chat-outbox-core.ts';
import { createAgentWaitsHandle } from './AgentWaits.tsx';
import type { AgentWaits } from './AgentWaits.tsx';
import { opensOperatorTurn } from '#shared/trace-turn.ts';
import type { DockBranch, DockHandle } from './Dock.tsx';
import { branchSessionIdsOf, placeTitleOf } from './branch-core.ts';
import { isStudioSession } from './studio-target.ts';
import { openStudioRepoDialog } from '../session-actions.ts';
import { CODEMAP_BOXES_MAX_PATHS, DIRECTOR_DIGEST_SESSIONS_MAX, isCodeMapBoardTitle } from '#shared/contracts/control/board-session-messages.ts';
import type { OpenBoardAsk } from '#shared/contracts/control/board-session-messages.ts';
import { directorDigestKeyOf } from '#shared/director-digest-key.ts';
import { standingMisfitOf } from '#shared/director-fit.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import studioCollection, { applyStudioReply, onStudioServerMessage } from '../state/collections/studio.ts';
import { runCodemapFolderSet } from '../state/actions/codemap-folder-set.ts';
import { runStudioMainEnsure } from '../state/actions/studio-main-ensure.ts';
import removeSessionAction from '../state/actions/remove-session.ts';
import { openPickAgentDialog } from './PickAgentDialog.tsx';
import { createStudioChrome } from './StudioChrome.tsx';
import { createStudioMenu } from './StudioMenu.tsx';
import type { StudioMenuEntry, StudioMenuHandle } from './StudioMenu.tsx';

const BOXES_TIMEOUT_MS = 10000;
const TRACE_PAGE_TIMEOUT_MS = 10000;
const TITLE_SIZE_FALLBACK_PX = 16;
const PEEK_OVERLAP_PX = 4;
const NO_SESSION_TEXT = 'Open a repo from the menu to see its code map.';
const EVERY_REPO_TEXT = 'your repos';
const OPEN_REPO_TEXT = 'Open a repo';
const NO_MAP_TEXT = 'This session has no code map yet.';
const NO_MAIN_TEXT = 'The Orchestrator did not start.';
const ORCHESTRATOR_TEXT = 'Orchestrator';
const RESTART_ORCHESTRATOR_TEXT = 'Restart Orchestrator';
const ACCOUNT_TEXT = 'Model and account';
const AGENT_FAILED_TEXT = 'The agent stopped unexpectedly.';
const AGENT_STALLED_TEXT = 'The agent stopped answering.';
const TURN_OPENINGS_KEPT = 20;

interface SessionWatch {
  feed: ChatFeed;
  presence: Presence;
  lastBeat: ActivityBeat | null;
  turnOpenedAts: number[];
  waits: AgentWaits;
  stopOutboxWatch: () => void;
  hasLoadedHistory: boolean;
}

interface ViewParts {
  root: HTMLElement;
  menu: StudioMenuHandle;
  menuOpener: HTMLButtonElement | null;
  topLeft: HTMLElement;
  noRepoChip: HTMLButtonElement;
  notice: HTMLElement;
  dockSlot: HTMLElement;
  agentMarks: AgentMarksHandle;
  askCards: AskCards;
  changesPeek: ChangesPeekHandle;
  diffPanel: DiffPanelHandle;
  guide: StudioGuideHandle;
  inspector: InspectorHandle;
  guest: BoardHostGuest;
}

let parts: ViewParts | null = null;
let isActive = false;
let mountedDockSessionId: string | null = null;
let ensuredAnchorId: string | null = null;
let answeredPathKeys = new Set<string>();
let peekedBoxId: string | null = null;
let fetchedAsks: { boardId: string; asks: readonly OpenBoardAsk[] } | null = null;
let requestedAsksKey: string | null = null;
const OPEN_ASKS_TIMEOUT_MS = 10000;
let unseenShownCards: { boardId: string; area: Rect } | null = null;
let askGlide: { askBoxIds: ReadonlySet<string>; returnArea: Rect; shownArea: Rect } | null = null;
const ASK_VIEW_TOP_MARGIN_PX = 64;
const ASK_VIEW_SIDE_MARGIN_PX = 24;
let hostCamera: Camera = { x: 0, y: 0, scale: 1 };
let selectedAgentId: string | null = null;
let dock: DockHandle | null = null;
type BoxesFlight = { sessionId: string; isEveryPathAsked: boolean };
let boxesFlight: BoxesFlight | null = null;
let lastSeenBoardVersion: number | null = null;
type MissingMap = { boardId: string | null; boardVersion: number | null; knownBoardIds: ReadonlySet<string> };

let missingMap: MissingMap | null = null;
let digestsRequestSerial = 0;
let fetchedDigestsKey: string | null = null;
let inFlightDigestsKey: string | null = null;
const staleRequests = new Set<'boxes' | 'box-ids' | 'dock'>(['box-ids']);
const dirtyTraceSessionIds = new Set<string>();
const watchBySessionId = new Map<string, SessionWatch>();

function isBranchOfShownSession(sessionId: string): boolean {
  const shownId = studioCollection.state.shownSessionId;
  if (shownId === null) return false;
  const sessionRecord = sessionsCollection.state.byId[sessionId];
  return branchParentIdOf(sessionRecord?.parent ?? sessionUIs.get(sessionId)?.parent ?? null) === shownId;
}

function studioSessionIds(): string[] {
  return [...sessionUIs].flatMap(([id, ui]) => isStudioSession(ui) ? [id] : []);
}

function pathKeyOf(sessionId: string, sessionPath: string): string {
  return `${sessionId}\n${sessionPath}`;
}

function planLimitsOfSession(sessionId: string, agent: string | null) {
  const vendor = planVendorOfAgent(agent);
  if (vendor === null) return null;
  const accountId = sessionAccountIdOf(sessionId);
  if (accountId !== null) return accountPlanLimitsOf(vendor, accountId);
  return accountPlanLimitsOf(vendor, null) ?? planLimitsOf(vendor);
}

function sessionRailFieldsOf(sessionId: string, canChangeModel: boolean): RailField[] {
  const agent = sessionUIs.get(sessionId)?.agent ?? null;
  return railFieldsOf({
    meter: sessionMeterOf(sessionId),
    selection: sessionModelSelectionOf(sessionId),
    planLimits: planLimitsOfSession(sessionId, agent),
    sessionCostUSD: sessionCostOf(sessionId),
    nowMs: clock.nowMs(),
    canChangeModel,
    agent,
  });
}

function phaseOfSession(sessionId: string): ChatPhase {
  const ui = sessionUIs.get(sessionId);
  return shownChatPhaseOf(chatPhaseOf(ui?.currentState), ui?.awaitingBackgroundTasks === true);
}

function changedFilesOf(sessionId: string) {
  return reviewOf(sessionId)?.files ?? [];
}

function changedFilesAtBox(boxId: string) {
  return [...watchBySessionId.keys()].flatMap((sessionId) => changedFilesOf(sessionId).filter((file) => boxIdOfSessionPath(sessionId, file.path) === boxId));
}

function watchedPathsOf(sessionId: string, watch: SessionWatch): string[] {
  return [...new Set([...presencePathsOf(watch.presence), ...changedFilesOf(sessionId).map((file) => file.path)])];
}

function pathsToAskBySessionId(isEveryPathAsked: boolean): Record<string, string[]> {
  return Object.fromEntries([...watchBySessionId].map(([sessionId, watch]) => [sessionId, watchedPathsOf(sessionId, watch).filter((sessionPath) => isEveryPathAsked || isUnaskedPath(sessionId, sessionPath)).slice(0, CODEMAP_BOXES_MAX_PATHS)]));
}

function unaskedPathsBySessionId(): Record<string, string[]> {
  return pathsToAskBySessionId(false);
}

function hasUnaskedPaths(): boolean {
  return Object.values(unaskedPathsBySessionId()).some((sessionPaths) => sessionPaths.length > 0);
}

function boxIdAtPointer(event: PointerEvent, overlayHost: HTMLElement): string | null {
  const hostRect = overlayHost.getBoundingClientRect();
  const boardX = (event.clientX - hostRect.left) / hostCamera.scale + hostCamera.x;
  const boardY = (event.clientY - hostRect.top) / hostCamera.scale + hostCamera.y;
  return studioCollection.state.changedBoxIds.find((boxId) => {
    const bounds = boundsOfHostBox(boxId);
    return bounds !== null && boardX >= bounds.x && boardX <= bounds.x + bounds.width && boardY >= bounds.y && boardY <= bounds.y + bounds.height;
  }) ?? null;
}

function peekSpotOf(bounds: Rect): { left: number; top: number } {
  return { left: (bounds.x + bounds.width - hostCamera.x) * hostCamera.scale - PEEK_OVERLAP_PX, top: (bounds.y - hostCamera.y) * hostCamera.scale };
}

function paintChangesPeek(): void {
  if (!parts) return;
  const bounds = peekedBoxId === null ? null : boundsOfHostBox(peekedBoxId);
  if (bounds === null) {
    parts.changesPeek.hide();
    return;
  }
  const files = changedFilesAtBox(peekedBoxId ?? '');
  const { left, top } = peekSpotOf(bounds);
  parts.changesPeek.show(files, left, top);
}

function moveOverlaysWithCamera(): void {
  if (!parts) return;
  parts.askCards.place(hostCamera);
  const peekBounds = peekedBoxId === null ? null : boundsOfHostBox(peekedBoxId);
  if (peekBounds === null) return;
  const { left, top } = peekSpotOf(peekBounds);
  parts.changesPeek.moveTo(left, top);
}

function peekChangedBox(event: PointerEvent): void {
  if (!parts || studioCollection.state.shownSessionId === null || event.buttons !== 0) return;
  if (event.target instanceof Node && parts.changesPeek.element.contains(event.target)) return;
  const overlayHost = parts.changesPeek.element.parentElement;
  const boxId = overlayHost === null ? null : boxIdAtPointer(event, overlayHost);
  if (boxId === peekedBoxId) return;
  peekedBoxId = boxId;
  const changingSessionIds = boxId === null ? [] : studioCollection.state.changingSessionIdsByBoxId[boxId] ?? [];
  for (const changingSessionId of changingSessionIds) reloadReview(changingSessionId);
  paintChangesPeek();
}

function openWatch(sessionId: string): SessionWatch {
  const watch: SessionWatch = {
    feed: createChatFeed({
      sessionId,
      workingDirectory: sessionWorkingDirectoryOf(sessionId) ?? sessionUIs.get(sessionId)?.path ?? null,
      requestPage: (payload) => sendControlRequest('session-trace', payload, { timeoutMs: TRACE_PAGE_TIMEOUT_MS }),
      onPartsChanged: () => {},
      onBeats: (beats) => {
        watch.lastBeat = beats.at(-1) ?? watch.lastBeat;
        paintPresence();
      },
      isTurnOver: () => chatPhaseOf(sessionsCollection.state.byId[sessionId]?.state ?? sessionUIs.get(sessionId)?.currentState) !== 'working',
      onReset: () => {},
      onRebuilt: () => {},
      onFailure: () => {},
      onRecords: (appendedRecords) => notePresenceRecords(sessionId, appendedRecords),
    }),
    presence: NO_PRESENCE,
    lastBeat: null,
    turnOpenedAts: [],
    waits: createAgentWaitsHandle(sessionId, showNotice),
    stopOutboxWatch: watchChatOutbox(sessionId, () => {
      if (isActive) paintPresence();
    }),
    hasLoadedHistory: false,
  };
  watch.feed.whenCaughtUp(() => {
    watch.hasLoadedHistory = true;
    paintPresence();
  });
  return watch;
}

function catchUpWatch(watch: SessionWatch): void {
  watch.feed.whenCaughtUp(paintPresence);
  watch.feed.refresh();
}

function syncWatches(): void {
  const wantedIds = new Set(studioSessionIds());
  let watchChangeCount = 0;
  for (const [sessionId, watch] of watchBySessionId) {
    if (wantedIds.has(sessionId)) continue;
    watch.feed.close();
    watch.waits.close();
    watch.stopOutboxWatch();
    watchBySessionId.delete(sessionId);
    dirtyTraceSessionIds.delete(sessionId);
    watchChangeCount += 1;
  }
  for (const sessionId of wantedIds) {
    if (watchBySessionId.has(sessionId)) continue;
    const watch = openWatch(sessionId);
    watchBySessionId.set(sessionId, watch);
    dirtyTraceSessionIds.delete(sessionId);
    watch.feed.refresh();
    watchChangeCount += 1;
  }
  if (watchChangeCount > 0) {
    staleRequests.add('dock');
    if (studioCollection.state.boxesAnsweredSessionId !== null) staleRequests.add('boxes');
  }
}

function answerAgent(sessionId: string, cardId: string, action: string, value: string): void {
  watchBySessionId.get(sessionId)?.waits.answer(cardId, action, value);
  paintPresence();
}

function selectAgent(agentId: string | null): void {
  selectedAgentId = agentId;
  paintPresence();
}

function branchStepBoxes(): { sessionId: string; stepBoxId: string | null }[] {
  const currentBoardId = studioCollection.state.boardId;
  const shownIdOf = shownIdOfBoard(currentBoardId === null ? null : tiledBoardOf(currentBoardId)?.board ?? null);
  return [...watchBySessionId.keys()].map((sessionId) => {
    const stepBoxId = sessionUIs.get(sessionId)?.parent?.box?.stepId;
    return { sessionId, stepBoxId: typeof stepBoxId === 'string' ? shownIdOf(stepBoxId) : null };
  });
}

function addressBox(clickedBoardId: string, boxId: string): void {
  if (clickedBoardId !== studioCollection.state.boardId || studioCollection.state.shownSessionId === null) return;
  const steppedBranchId = branchIdOfStepBox(branchStepBoxes(), boxId);
  if (steppedBranchId !== null) {
    selectAgent(steppedBranchId);
    return;
  }
  const choice = studioCollection.state.boxChoiceById[boxId];
  if (choice === undefined) return;
  dock?.addressBox(choice.boxId, placeTitleOf(choice.repoName, choice.title));
}

function shownBranchIds(): string[] {
  const shownId = studioCollection.state.shownSessionId;
  if (shownId === null) return [];
  return branchSessionIdsOf(sessionUIs, shownId);
}

function dockBranchesOf(branchIds: readonly string[]): DockBranch[] {
  return branchIds.flatMap((branchId) => {
    const ui = sessionUIs.get(branchId);
    const branchBox = ui?.parent?.box;
    if (!ui || !branchBox) return [];
    return [{
      sessionId: branchId,
      name: sessionName(ui) || branchId.slice(0, 8),
      workingDirectory: sessionWorkingDirectoryOf(branchId) ?? ui.path,
      agentId: ui.agent ?? null,
      aboutTitle: placeTitleOf(branchBox.repoName, branchBox.title).trim(),
      isTurnOver: () => chatPhaseOf(sessionUIs.get(branchId)?.currentState) !== 'working',
    }];
  });
}

function syncBranches(): void {
  dock?.setBranches(dockBranchesOf(shownBranchIds()));
}

function paintAsks(): void {
  if (!parts) return;
  requestOpenAsksIfStale();
  const shownId = studioCollection.state.shownSessionId;
  const currentBoardId = studioCollection.state.boardId;
  const askingSessionIds = new Set(shownId === null ? [] : [shownId, ...shownBranchIds()]);
  const openAsks = fetchedAsks !== null && fetchedAsks.boardId === currentBoardId ? fetchedAsks.asks : [];
  const shownAsks = asksOfSessions(openAsks, askingSessionIds);
  const newAsks = parts.askCards.paint(currentBoardId, shownAsks, hostCamera);
  const overlay = parts.askCards.element;
  returnFromAnsweredAsk(shownAsks, overlay);
  const askArea = unionOf(newAsks.map((shown) => shown.rect));
  if (askArea === null) return;
  const shownArea = viewAreaShowing(askArea);
  if (shownArea === null) return;
  askGlide = { askBoxIds: new Set(newAsks.map((shown) => shown.askBoxId)), returnArea: currentViewArea(overlay), shownArea };
  glideHostTo(shownArea);
}

function viewAreaShowing(area: Rect): Rect | null {
  if (!parts) return null;
  const overlay = parts.askCards.element;
  const rightReservedPx = reservedRightOf(overlay, parts.guide.element);
  const clearArea = clearViewArea(overlay.clientWidth, overlay.clientHeight, reservedBelow(parts.dockSlot, overlay), rightReservedPx);
  return viewMovedToShow(area, clearArea, currentViewArea(overlay));
}

function revealShownCards(): void {
  const shownCards = unseenShownCards;
  if (shownCards === null || shownCards.boardId !== studioCollection.state.boardId || !parts) return;
  unseenShownCards = null;
  dismissAgentChange();
  const shownArea = viewAreaShowing(shownCards.area);
  if (shownArea !== null) glideHostTo(shownArea);
}

function showBoardChange(sessionId: string, boardChange: AgentChip): void {
  if (boardChange.boardId !== studioCollection.state.boardId) return;
  markAgentChangeShown(sessionId, boardChange.change);
  dismissAgentChange();
  ringAgentChange(boardChange.boardId, boardChange.change.boxes);
  const changedArea = unionOf(boardChange.change.boxes.map((box) => box.rect));
  const shownArea = changedArea === null ? null : viewAreaShowing(changedArea);
  if (shownArea !== null) glideHostTo(shownArea);
}

onAgentChange((_sessionId, boardChange) => {
  const shownCardArea = unionOf(boardChange.change.boxes.filter((box) => SHOWN_BOX_ID_RE.test(box.id)).map((box) => box.rect));
  if (shownCardArea !== null) unseenShownCards = { boardId: boardChange.boardId, area: shownCardArea };
});

function requestOpenAsksIfStale(): void {
  const askedBoardId = studioCollection.state.boardId;
  const heldVersion = askedBoardId === null ? null : (tiledBoardOf(askedBoardId)?.version ?? boardSummariesOf().find((summary) => summary.id === askedBoardId)?.version ?? null);
  if (askedBoardId === null || heldVersion === null) return;
  const versionKey = `${askedBoardId}@${heldVersion}`;
  if (requestedAsksKey === versionKey) return;
  requestedAsksKey = versionKey;
  void sendControlRequest('board-asks-of', { boardId: askedBoardId }, { timeoutMs: OPEN_ASKS_TIMEOUT_MS })
    .then((reply) => {
      if (requestedAsksKey !== versionKey) return;
      if (reply.type !== 'board-asks-of-result' || !reply.ok) {
        requestedAsksKey = null;
        return;
      }
      fetchedAsks = { boardId: askedBoardId, asks: reply.asks };
      paintAsks();
    }, () => {
      if (requestedAsksKey === versionKey) requestedAsksKey = null;
    });
}

function currentViewArea(overlay: HTMLElement): Rect {
  return { x: hostCamera.x, y: hostCamera.y, width: overlay.clientWidth / hostCamera.scale, height: overlay.clientHeight / hostCamera.scale };
}

function isSameArea(left: Rect, right: Rect): boolean {
  return Math.abs(left.x - right.x) < 1 && Math.abs(left.y - right.y) < 1 && Math.abs(left.width - right.width) < 1 && Math.abs(left.height - right.height) < 1;
}

function returnFromAnsweredAsk(shownAsks: readonly { askBoxId: string }[], overlay: HTMLElement): void {
  if (askGlide === null) return;
  const glide = askGlide;
  if (shownAsks.some((shown) => glide.askBoxIds.has(shown.askBoxId))) return;
  askGlide = null;
  if (isSameArea(currentViewArea(overlay), glide.shownArea)) glideHostTo(glide.returnArea);
}

function reservedRightOf(overlay: HTMLElement, guideElement: HTMLElement): number {
  if (guideElement.hidden) return 0;
  return Math.max(0, overlay.getBoundingClientRect().right - guideElement.getBoundingClientRect().left);
}

function clearViewArea(viewWidthPx: number, viewHeightPx: number, reservedBottomPx: number, reservedRightPx: number): Rect {
  const scale = hostCamera.scale;
  return { x: hostCamera.x + ASK_VIEW_SIDE_MARGIN_PX / scale, y: hostCamera.y + ASK_VIEW_TOP_MARGIN_PX / scale, width: Math.max(0, viewWidthPx - ASK_VIEW_SIDE_MARGIN_PX * 2 - reservedRightPx) / scale, height: Math.max(0, viewHeightPx - ASK_VIEW_TOP_MARGIN_PX - reservedBottomPx) / scale };
}

function sessionBoxIds(): string[] {
  const presenceBoxIds = [...watchBySessionId].flatMap(([sessionId, watch]) => [watch.presence.workedPath, ...watch.presence.namedPaths].flatMap((presencePath) => boxIdOfPresencePath(sessionId, presencePath) ?? []));
  const branchBoxIds = shownBranchIds().flatMap((branchId) => sessionUIs.get(branchId)?.parent?.box?.id ?? []);
  return [...presenceBoxIds, ...branchBoxIds, ...studioCollection.state.changedBoxIds];
}

function reservedBelow(element: HTMLElement | null, overlay: HTMLElement): number {
  if (element === null) return 0;
  return Math.max(0, overlay.getBoundingClientRect().bottom - element.getBoundingClientRect().top);
}

function firstView(mapBounds: Rect, viewWidthPx: number, viewHeightPx: number): GuestFirstView {
  if (!parts) return { isReady: true, camera: null };
  const dockBar = parts.dockSlot.querySelector<HTMLElement>('[data-board-island]');
  const shownId = studioCollection.state.shownSessionId;
  const isWaitingForSession = shownId !== null && (dockBar === null || studioCollection.state.boxesAnsweredSessionId !== shownId);
  if (isWaitingForSession) return { isReady: false };
  const titleSizePx = Number.parseFloat(getComputedStyle(parts.root).getPropertyValue('--type-title')) || TITLE_SIZE_FALLBACK_PX;
  const sessionArea = unionOf(sessionBoxIds().flatMap((boxId) => studioCollection.state.boxRectById[boxId] ?? []));
  const reservedBottomPx = reservedBelow(dockBar, parts.askCards.element);
  return { isReady: true, camera: firstViewCamera({ mapBounds, sessionArea, viewWidthPx, viewHeightPx, reservedBottomPx, floorScale: readableFloorScale(titleSizePx) }) };
}

function showNotice(text: string | null): void {
  if (!parts) return;
  parts.notice.hidden = text === null;
  parts.notice.textContent = text ?? '';
  paintPresence();
}

function seatOnHost(): void {
  if (!parts || !isActive) return;
  const currentBoardId = studioCollection.state.boardId;
  parts.root.dataset.map = currentBoardId === null ? 'none' : 'shown';
  showBoardBeside(currentBoardId, null, parts.guest);
}

function boxIdOfSessionPath(sessionId: string, sessionPath: string): string | null {
  return studioCollection.state.boxesBySessionId[sessionId]?.boxIdByPath[sessionPath] ?? null;
}

function boxIdOfPresencePath(sessionId: string, presencePath: string | null): string | null {
  if (presencePath === null) return null;
  return boxIdOfSessionPath(sessionId, presencePath);
}

function latestMisfitOf(sessionId: string, watch: SessionWatch): string | null {
  return standingMisfitOf([...watch.turnOpenedAts].reverse().map((openedAt) => studioCollection.state.verdictByKey[directorDigestKeyOf(sessionId, openedAt)]));
}

function latestDigestOf(sessionId: string, watch: SessionWatch): string | null {
  for (const openedAt of [...watch.turnOpenedAts].reverse()) {
    const digest = directorDigestOf(sessionId, openedAt);
    if (digest !== null) return digest;
  }
  return null;
}

function stoppedReasonOf(sessionId: string): string | null {
  const sessionRecord = sessionsCollection.state.byId[sessionId];
  const ui = sessionUIs.get(sessionId);
  const state = sessionRecord?.state ?? ui?.currentState;
  if (state !== STATES.DORMANT) return null;
  const reason = sessionRecord?.failureReason?.trim() ?? '';
  return reason.length > 0 ? reason : null;
}

function agentFailureOf(sessionId: string, isAsking: boolean): string | null {
  const stoppedReason = stoppedReasonOf(sessionId);
  if (stoppedReason !== null) return stoppedReason;
  const sessionRecord = sessionsCollection.state.byId[sessionId];
  const ui = sessionUIs.get(sessionId);
  const state = sessionRecord?.state ?? ui?.currentState;
  if (state === STATES.FAILED) {
    const reason = sessionRecord?.failureReason?.trim() ?? '';
    return reason.length > 0 ? reason : AGENT_FAILED_TEXT;
  }
  const failedOutbox = chatOutboxEntriesOf(sessionId).find((entry) => entry.state === 'failed');
  if (failedOutbox !== undefined) return queuedStatusOf(failedOutbox);
  const isWaitingElsewhere = WAIT_ELSEWHERE_PROMPT_KINDS.has(ui?.pendingPromptKind ?? '');
  if (state === STATES.WAITING && !isAsking && !isWaitingElsewhere) return AGENT_STALLED_TEXT;
  return null;
}

const NO_FACTS: InspectorFacts = { phase: 'quiet', beat: null, digest: null, misfit: null, failure: null, canPickAgent: false, repos: [] };

function inspectorFactsOf(agentId: string): InspectorFacts {
  const watch = watchBySessionId.get(agentId);
  if (watch === undefined) return NO_FACTS;
  const isOrchestrator = agentId === studioCollection.state.shownSessionId;
  const phase = phaseOfSession(agentId);
  return {
    phase,
    beat: phase === 'working' ? watch.lastBeat : null,
    digest: isOrchestrator ? null : latestDigestOf(agentId, watch),
    misfit: latestMisfitOf(agentId, watch),
    failure: agentFailureOf(agentId, watch.waits.isAsking()),
    canPickAgent: isOrchestrator && stoppedReasonOf(agentId) !== null,
    repos: isOrchestrator ? studioCollection.state.areas.map(({ repoName, repoDir }) => ({ repoName, repoDir })) : [],
  };
}

function inspectorPresencesOf(): Map<string, InspectorPresence> {
  return new Map([...watchBySessionId].flatMap(([sessionId, watch]): [string, InspectorPresence][] => [
    [sessionId, { ...watch.presence, hasWait: watch.waits.isAsking() }],
    ...[...watch.presence.pathsBySubagentId].map(([subagentId, subagentPaths]): [string, InspectorPresence] => [`${sessionId}/${subagentId}`, { ...subagentPaths, hasWait: false }]),
  ]));
}

function messagesSentBy(sessionId: string, watch: SessionWatch): AgentMessage[] {
  return watch.presence.sentMessages.map((message) => ({ fromSessionId: sessionId, toSessionId: message.toSessionId, at: message.at }));
}

function agentMessagesOf(): AgentMessage[] {
  return [...watchBySessionId].flatMap(([sessionId, watch]) => messagesSentBy(sessionId, watch));
}

function messageSendersOf(): MessageSender[] {
  return [...watchBySessionId].flatMap(([sessionId, watch]) => watch.hasLoadedHistory ? [{ sessionId, messages: messagesSentBy(sessionId, watch) }] : []);
}

function inspectorModelOf(roster: readonly AgentRow[], agentId: string | null): InspectorModel | null {
  const view = agentId === null ? null : inspectorViewOf(roster, inspectorPresencesOf(), agentMessagesOf(), agentId);
  if (view === null) return null;
  return { view, facts: inspectorFactsOf(view.agentId), waitsElement: watchBySessionId.get(view.agentId)?.waits.element ?? null };
}

function sessionStateOfId(sessionId: string) {
  return sessionStateOf(sessionsCollection.state.byId[sessionId]?.state ?? sessionUIs.get(sessionId)?.currentState);
}

function shownBoxIdOfPath(sessionId: string, sessionPath: string | null, shownIdOf: (boxId: string) => string): string | null {
  const boxId = boxIdOfPresencePath(sessionId, sessionPath);
  return boxId === null ? null : shownIdOf(boxId);
}

function agentSourcesOf(shownIdOf: (boxId: string) => string): AgentSource[] {
  const shownId = studioCollection.state.shownSessionId;
  return [...watchBySessionId].flatMap(([sessionId, watch]) => {
    const ui = sessionUIs.get(sessionId);
    if (!ui) return [];
    const branchBox = ui.parent?.box ?? null;
    const homeBoxIds = branchBox === null ? [] : [...new Set([branchBox.stepId, branchBox.id].flatMap((boxId) => typeof boxId === 'string' ? [shownIdOf(boxId)] : []))];
    const subagents = [...watch.presence.pathsBySubagentId].map(([subagentId, subagentPaths]) => ({ subagentId, workedBoxId: shownBoxIdOfPath(sessionId, subagentPaths.workedPath, shownIdOf) }));
    return [{
      sessionId,
      parentId: branchParentIdOf(ui.parent),
      isOrchestrator: sessionId === shownId,
      name: sessionId === shownId ? ORCHESTRATOR_TEXT : branchBox?.title ?? (sessionName(ui) || sessionId.slice(0, 8)),
      state: sessionStateOfId(sessionId),
      isAwaitingBackgroundTasks: ui.awaitingBackgroundTasks === true,
      homeBoxIds,
      workedBoxId: shownBoxIdOfPath(sessionId, watch.presence.turnWorkedPath, shownIdOf),
      subagents,
    }];
  });
}

function shownBoxIdsOfPaths(sessionId: string, paths: readonly string[], shownIdOf: (boxId: string) => string): string[] {
  return [...new Set(paths.flatMap((presencePath) => shownBoxIdOfPath(sessionId, presencePath, shownIdOf) ?? []))];
}

function paintAgentMarks(tiled: ReturnType<typeof tiledBoardOf>, roster: readonly AgentRow[]): void {
  if (!parts) return;
  const board = tiled?.board ?? null;
  const shownBoundsOf = shownBoundsOfBoard(board, boundsOfHostBox);
  const shownIdOf = shownIdOfBoard(board);
  const presences = [...watchBySessionId].map(([sessionId, watch]) => ({ state: sessionStateOfId(sessionId), readBoxIds: shownBoxIdsOfPaths(sessionId, watch.presence.readPaths, shownIdOf), editedBoxIds: shownBoxIdsOfPaths(sessionId, watch.presence.editedPaths, shownIdOf) }));
  parts.agentMarks.paint({
    roster,
    tints: shownTintsOf(tierByBoxIdOf(presences), shownBoundsOf),
    places: { boxRectOf: shownBoundsOf, restPoint: restPointAbove(tiled?.layout.plan?.titleAt ?? null, shownMapBoundsOfBoard(board, boundsOfHostBox)) },
    wireGraph: tiled?.wireGraph() ?? NO_WIRE_GRAPH,
    selectedAgentId,
    messageSenders: messageSendersOf(),
  });
}

function paintPresence(): void {
  if (!parts || !isActive) return;
  const currentBoardId = studioCollection.state.boardId;
  const tiled = currentBoardId === null ? null : tiledBoardOf(currentBoardId);
  for (const watch of watchBySessionId.values()) watch.waits.sync();
  const roster = rosterOf(agentSourcesOf(shownIdOfBoard(tiled?.board ?? null)));
  selectedAgentId = selectedAgentIdIn(roster, selectedAgentId);
  paintAgentMarks(tiled, roster);
  parts.inspector.paint(inspectorModelOf(roster, selectedAgentId));
  dock?.paintActivity();
  paintAsks();
}

function directorDigestOf(sessionId: string, openedAt: number): string | null {
  return studioCollection.state.verdictByKey[directorDigestKeyOf(sessionId, openedAt)]?.digest ?? null;
}

function directorChatLineOf(sessionId: string, openedAt: number): string | null {
  return studioCollection.state.verdictByKey[directorDigestKeyOf(sessionId, openedAt)]?.chatLine ?? null;
}

function digestsCacheKeyFor(shownId: string): string {
  const revisions = studioCollection.state.digestRevisionBySessionId;
  const sessionIds = [shownId, ...watchBySessionId.keys()].slice(0, DIRECTOR_DIGEST_SESSIONS_MAX);
  return sessionIds.map((sessionId) => `${sessionId}@${revisions[sessionId] ?? 0}`).join(',');
}

function requestDigests(): void {
  const shownId = studioCollection.state.shownSessionId;
  if (shownId === null) return;
  const cacheKey = digestsCacheKeyFor(shownId);
  digestsRequestSerial += 1;
  const serial = digestsRequestSerial;
  inFlightDigestsKey = cacheKey;
  const sessionIds = [shownId, ...watchBySessionId.keys()].slice(0, DIRECTOR_DIGEST_SESSIONS_MAX);
  sendControlRequest('director-digests', { id: shownId, sessionIds }, { timeoutMs: BOXES_TIMEOUT_MS })
    .then((reply) => {
      if (serial !== digestsRequestSerial) return;
      inFlightDigestsKey = null;
      if (reply.type !== 'director-digests-result' || !reply.ok) return;
      fetchedDigestsKey = cacheKey;
      applyStudioReply(reply);
      dock?.refreshDigests();
      paintPresence();
    })
    .catch(() => {
      if (serial === digestsRequestSerial) inFlightDigestsKey = null;
    });
}

function requestDigestsIfStale(): void {
  const shownId = studioCollection.state.shownSessionId;
  if (shownId === null) return;
  const nextKey = digestsCacheKeyFor(shownId);
  if (fetchedDigestsKey === nextKey || inFlightDigestsKey === nextKey) return;
  requestDigests();
}

async function setFolderOpen(folderBoardId: string, frameId: string, isOpen: boolean): Promise<boolean> {
  const mapSessionId = studioCollection.state.shownSessionId;
  if (mapSessionId === null || folderBoardId !== studioCollection.state.boardId) return false;
  const outcome = await runCodemapFolderSet({ id: mapSessionId, boxId: frameId, isOpen });
  if (!outcome.ok) {
    showNotice(outcome.error.message || NO_MAP_TEXT);
    return false;
  }
  return outcome.reply.type === 'codemap-folder-set-result' && outcome.reply.ok;
}

function notePresenceRecords(sessionId: string, appendedRecords: readonly TraceRecord[]): void {
  const watch = watchBySessionId.get(sessionId);
  if (!watch) return;
  const workingDirectory = sessionWorkingDirectoryOf(sessionId) ?? sessionUIs.get(sessionId)?.path ?? null;
  const nextPresence = foldPresence(watch.presence, appendedRecords, workingDirectory, sessionUIs.get(sessionId)?.isStudioMain === true);
  const openedAts = appendedRecords.filter(opensOperatorTurn).map((record) => record.ts);
  watch.turnOpenedAts = [...watch.turnOpenedAts, ...openedAts].slice(-TURN_OPENINGS_KEPT);
  const hasNewPath = presencePathsOf(nextPresence).some((presencePath) => isUnaskedPath(sessionId, presencePath));
  watch.presence = nextPresence;
  if (hasNewPath) {
    if (!isActive) {
      staleRequests.add('boxes');
      return;
    }
    requestBoxes();
    return;
  }
  paintPresence();
}

function isUnaskedPath(sessionId: string, sessionPath: string): boolean {
  return boxIdOfSessionPath(sessionId, sessionPath) === null && !answeredPathKeys.has(pathKeyOf(sessionId, sessionPath));
}

function titledMapBoardIdOf(): string | null {
  const titledBoards = boardSummariesOf().filter((summary) => isCodeMapBoardTitle(summary.title));
  return titledBoards.length === 1 ? titledBoards[0].id : null;
}

function missingMapOf(boardId: string | null): MissingMap {
  const summaries = boardSummariesOf();
  return { boardId, boardVersion: summaries.find((summary) => summary.id === boardId)?.version ?? null, knownBoardIds: new Set(summaries.map((summary) => summary.id)) };
}

function isMissingMapRedrawn(missing: MissingMap): boolean {
  const summaries = boardSummariesOf();
  if (missing.boardId === null) return summaries.some((summary) => !missing.knownBoardIds.has(summary.id));
  return (summaries.find((summary) => summary.id === missing.boardId)?.version ?? null) !== missing.boardVersion;
}

function followMissingMap(): void {
  if (!isActive || missingMap === null || !isMissingMapRedrawn(missingMap)) return;
  missingMap = missingMapOf(missingMap.boardId);
  requestBoxes();
}

function showMapState(mapState: StudioMapState): void {
  const studioAreas = studioCollection.state.areas;
  parts?.guide.show(mapState, studioAreas.length === 1 ? studioAreas[0].repoName : EVERY_REPO_TEXT);
}

function showMapMissing(text: string, isMapFailed: boolean, mapBoardId: string | null): void {
  showMapState(isMapFailed ? 'failed' : 'building');
  showNotice(parts?.guide.isShowingWelcome() ? null : text);
  missingMap = missingMapOf(mapBoardId);
}

function shouldRequestBoxes(sessionId: string): boolean {
  if (boxesFlight?.sessionId === sessionId && !staleRequests.has('boxes')) return false;
  if (studioCollection.state.boxesAnsweredSessionId !== sessionId) return true;
  if (missingMap !== null) return true;
  if (staleRequests.has('boxes')) return true;
  return hasUnaskedPaths();
}

function settleBoxesFlight(flight: BoxesFlight): boolean {
  if (boxesFlight === flight) boxesFlight = null;
  const isApplied = isActive && flight.sessionId === studioCollection.state.shownSessionId;
  if (!isApplied && flight.isEveryPathAsked) staleRequests.add('box-ids');
  return isApplied;
}

function askAgainIfWanted(): void {
  if (boxesFlight !== null) return;
  if (!staleRequests.has('boxes') && !hasUnaskedPaths()) return;
  requestBoxes();
}

function requestBoxes(): void {
  const sessionId = studioCollection.state.shownSessionId;
  if (sessionId === null) return;
  if (boxesFlight?.sessionId === sessionId) {
    staleRequests.add('boxes');
    return;
  }
  staleRequests.delete('boxes');
  const isEveryPathAsked = staleRequests.delete('box-ids');
  const flight: BoxesFlight = { sessionId, isEveryPathAsked };
  boxesFlight = flight;
  const askedPathsBySessionId = pathsToAskBySessionId(isEveryPathAsked);
  const showMissingAndFirstView = (text: string, isMapFailed: boolean) => {
    showMapMissing(text, isMapFailed, studioCollection.state.boardId ?? titledMapBoardIdOf());
    paintBoard();
  };
  const finishUnanswered = (showWhy: () => void) => {
    if (isEveryPathAsked) staleRequests.add('box-ids');
    showWhy();
    if (staleRequests.has('boxes')) requestBoxes();
  };
  sendControlRequest('codemap-boxes-of', { id: sessionId, pathsBySessionId: askedPathsBySessionId }, { timeoutMs: BOXES_TIMEOUT_MS })
    .then((reply) => {
      if (!settleBoxesFlight(flight)) return;
      if (reply.type !== 'codemap-boxes-of-response') return finishUnanswered(paintBoard);
      applyStudioReply(reply, { watchedSessionIds: new Set(watchBySessionId.keys()), isEveryPathAsked });
      if (!reply.ok) return finishUnanswered(() => showMissingAndFirstView(reply.error ?? NO_MAP_TEXT, reply.isMapFailed));
      if (reply.boardId === null || reply.areas.length === 0) return finishUnanswered(() => showMissingAndFirstView(NO_MAP_TEXT, false));
      missingMap = null;
      lastSeenBoardVersion = boardSummariesOf().find((summary) => summary.id === reply.boardId)?.version ?? null;
      const unmappedArea = reply.areas.find((area) => area.mapError !== null);
      showNotice(unmappedArea ? `${unmappedArea.repoName}: ${unmappedArea.mapError}` : null);
      showMapState('drawn');
      if (isEveryPathAsked) answeredPathKeys = new Set();
      for (const [askedId, askedPaths] of Object.entries(askedPathsBySessionId)) {
        for (const askedPath of askedPaths) answeredPathKeys.add(pathKeyOf(askedId, askedPath));
      }
      seatOnHost();
      paintBoard();
      askAgainIfWanted();
    })
    .catch(() => {
      if (!settleBoxesFlight(flight)) return;
      applyStudioReply({
        type: 'codemap-boxes-of-response',
        id: sessionId,
        requestId: null,
        ok: false,
        boardId: null,
        boxesBySessionId: {},
        areas: [],
        boxRectById: {},
        boxChoices: [],
        isMapFailed: true,
        error: NO_MAP_TEXT,
      });
      finishUnanswered(() => showMissingAndFirstView(NO_MAP_TEXT, true));
      if (boxesFlight === null) staleRequests.add('boxes');
    });
}

function mountDock(): void {
  dock?.close();
  dock = null;
  parts?.dockSlot.replaceChildren();
  const sessionId = studioCollection.state.shownSessionId;
  if (!parts || sessionId === null) return;
  const ui = sessionUIs.get(sessionId);
  dock = mountDockIsland(parts.dockSlot, parts.root, {
    sessionId,
    name: ORCHESTRATOR_TEXT,
    workingDirectory: sessionWorkingDirectoryOf(sessionId) ?? ui?.path ?? null,
    agentId: ui?.agent ?? null,
    isTurnOver: () => chatPhaseOf(sessionsCollection.state.byId[sessionId]?.state ?? sessionUIs.get(sessionId)?.currentState) !== 'working',
    hasFailure: () => agentFailureOf(sessionId, watchBySessionId.get(sessionId)?.waits.isAsking() ?? false) !== null,
    boxChoices: () => studioCollection.state.boxChoices,
    digestOf: directorChatLineOf,
    progressAnswers: () => studioCollection.state.progressAnswers.filter((answer) => answer.sessionId === sessionId),
    railFields: (canChangeModel) => sessionRailFieldsOf(sessionId, canChangeModel),
    onDelivered: (kind) => parts?.guide.markDone(kind),
    outbox: () => chatOutboxEntriesOf(sessionId).filter((entry) => entry.origin === 'operator'),
    activity: () => {
      const phase = phaseOfSession(sessionId);
      return { phase, beat: phase === 'working' ? watchBySessionId.get(sessionId)?.lastBeat ?? null : null };
    },
    mapBoardId: () => studioCollection.state.boardId,
    showBoardChange,
  });
  staleRequests.add('dock');
  syncBranches();
}

function showSession(sessionId: string | null): void {
  const isSameSession = sessionId === mountedDockSessionId;
  if (parts) parts.noRepoChip.hidden = sessionId !== null;
  if (sessionId === null) {
    boxesFlight = null;
    staleRequests.clear();
    lastSeenBoardVersion = null;
    digestsRequestSerial += 1;
    fetchedDigestsKey = null;
    inFlightDigestsKey = null;
    mountedDockSessionId = null;
    seatOnHost();
    mountDock();
    showMapState('absent');
    showNotice(NO_SESSION_TEXT);
    return;
  }
  if (!isSameSession) {
    mountedDockSessionId = sessionId;
    answeredPathKeys = new Set();
    staleRequests.add('box-ids');
    fetchedDigestsKey = null;
    peekedBoxId = null;
    parts?.changesPeek.hide();
    parts?.diffPanel.close();
    mountDock();
    requestDigestsIfStale();
  }
  if (shouldRequestBoxes(sessionId)) requestBoxes();
}

function closeMenu(): void {
  if (!parts) return;
  parts.menu.element.hidden = true;
  parts.menuOpener?.setAttribute('aria-expanded', 'false');
  parts.menuOpener = null;
}

function showStudio(): void {
  syncWatches();
  const orchestratorId = studioCollection.state.shownSessionId;
  showSession(orchestratorId);
  const anchorId = orchestratorId === null ? studioSessionIds()[0] ?? null : null;
  if (anchorId === null || anchorId === ensuredAnchorId) return;
  ensuredAnchorId = anchorId;
  ensureOrchestrator(anchorId);
}

function ensureOrchestrator(anchorSessionId: string): void {
  void runStudioMainEnsure({ id: anchorSessionId }).then((outcome) => {
    if (!outcome.ok) {
      showNotice(outcome.error.message || NO_MAIN_TEXT);
      return;
    }
    refreshBoardSessionView();
  });
}

function openStudioRepo(repoDir: string | null = null): void {
  openStudioRepoDialog(() => {
    refreshBoardSessionView();
    requestBoxes();
  }, repoDir);
}

function menuActionItem(label: string, action: string, onPick: () => void): StudioMenuEntry {
  return {
    kind: 'item',
    label,
    action,
    onPick: () => {
      closeMenu();
      onPick();
    },
  };
}

function restartAgent(sessionId: string): void {
  const ui = sessionUIs.get(sessionId);
  if (!ui) return;
  void loadResumeDialog().then((resumeDialog) => resumeDialog?.openRestartDialog(sessionId, { readState: () => ui.currentState, canListEarlier: true }));
}

async function closeBranchAgent(sessionId: string): Promise<string | null> {
  const ui = sessionUIs.get(sessionId);
  const label = ui ? sessionName(ui) : undefined;
  const outcome = await removeSessionAction({ id: sessionId, label });
  if (!outcome.ok) return outcome.error.message;
  if (outcome.reply.type !== 'remove-session-result' || outcome.reply.ok) return null;
  return outcome.reply.error ?? null;
}

function openMenu(opener: HTMLButtonElement): void {
  if (!parts) return;
  const openRepoItem = menuActionItem(OPEN_REPO_TEXT, 'board-session-open-repo', () => openStudioRepo());
  const orchestratorId = studioCollection.state.shownSessionId;
  const isOrchestratorStopped = orchestratorId !== null && stoppedReasonOf(orchestratorId) !== null;
  const orchestratorItems: StudioMenuEntry[] = orchestratorId === null ? [] : [
    { kind: 'rule' },
    ...(isOrchestratorStopped ? [menuActionItem(PICK_AGENT_TEXT, 'board-session-pick-agent', () => openPickAgentDialog(orchestratorId))] : []),
    menuActionItem(RESTART_ORCHESTRATOR_TEXT, 'board-session-agent-restart', () => restartAgent(orchestratorId)),
    menuActionItem(ACCOUNT_TEXT, 'board-session-agent-account', () => openSwitchAccountDialog(orchestratorId)),
  ];
  parts.menu.open([openRepoItem, ...orchestratorItems]);
  parts.menu.element.hidden = false;
  parts.menuOpener = opener;
  opener.setAttribute('aria-expanded', 'true');
}

function mountBoardSessionView(panel: HTMLElement): void {
  const menu = createStudioMenu();
  const { root, topLeft, noRepoChip, notice, dockSlot, inspectorHost } = createStudioChrome(() => {
    if (parts?.menuOpener === parts?.noRepoChip) return closeMenu();
    closeMenu();
    parts?.topLeft.append(menu.element);
    if (parts) openMenu(parts.noRepoChip);
  });
  const agentMarks = createAgentMarks(selectAgent);
  const inspector = mountInspectorIsland(inspectorHost, root, {
    select: selectAgent,
    close: () => selectAgent(null),
    message: (sessionId, name) => dock?.addressSession(sessionId, name),
    restart: restartAgent,
    switchAccount: openSwitchAccountDialog,
    pickAgent: openPickAgentDialog,
    closeBranch: closeBranchAgent,
    openRepo: openStudioRepo,
    answer: answerAgent,
  });
  const askCards = createAskCards();
  const diffPanel = createDiffPanel();
  const guide = createStudioGuide();
  const changesPeek = createChangesPeek((file) => {
    peekedBoxId = null;
    changesPeek.hide();
    diffPanel.open(file);
    guide.markDone('diff');
  });
  root.addEventListener('pointermove', peekChangedBox, { capture: true });
  root.addEventListener('pointerleave', () => {
    peekedBoxId = null;
    changesPeek.hide();
  });
  onReviewChange((sessionId) => {
    if (!isActive || !watchBySessionId.has(sessionId)) return;
    if (hasUnaskedPaths()) requestBoxes();
    paintChangesPeek();
  });
  panel.replaceChildren(root);
  const guest: BoardHostGuest = {
    chrome: topLeft,
    overlays: [notice, guide.element, dockSlot, inspector.element, askCards.element, changesPeek.element, diffPanel.element],
    worldLayer: agentMarks.element,
    markedBoxIds: () => new Set(studioCollection.state.changedBoxIds),
    firstView,
    setStackOpen: setFolderOpen,
    onBoxClicked: addressBox,
    onPainted: (camera) => {
      hostCamera = camera;
      revealShownCards();
      paintPresence();
      paintChangesPeek();
    },
    onCameraMoved: (camera) => {
      hostCamera = camera;
      moveOverlaysWithCamera();
    },
  };
  parts = { root, menu, menuOpener: null, topLeft, noRepoChip, notice, dockSlot, agentMarks, askCards, inspector, changesPeek, diffPanel, guide, guest };
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || menu.element.hidden || isModalOpen()) return;
    closeMenu();
  });
  document.addEventListener('pointerdown', (event) => {
    if (menu.element.hidden || !(event.target instanceof Node) || menu.element.contains(event.target) || parts?.menuOpener?.contains(event.target)) return;
    closeMenu();
  });
  onBoardListChanged(() => {
    const currentBoardId = studioCollection.state.boardId;
    if (currentBoardId !== null) {
      const currentVersion = boardSummariesOf().find((summary) => summary.id === currentBoardId)?.version ?? null;
      if (lastSeenBoardVersion !== null && currentVersion !== lastSeenBoardVersion) {
        staleRequests.add('boxes');
        staleRequests.add('box-ids');
      }
      lastSeenBoardVersion = currentVersion;
    }
    followMissingMap();
  });
  onStudioServerMessage((message) => {
    if (message.type === 'snapshot') {
      fetchedDigestsKey = null;
      staleRequests.add('boxes');
      staleRequests.add('box-ids');
      staleRequests.add('dock');
      for (const sessionId of watchBySessionId.keys()) dirtyTraceSessionIds.add(sessionId);
      return;
    }
    if (message.type !== 'director-digest-kept') return;
    if (isActive && (message.id === studioCollection.state.shownSessionId || watchBySessionId.has(message.id))) requestDigests();
  });
  watchCollection(
    studioCollection,
    (state) => state.areas.map((area) => `${area.repoKey}:${area.isFolded}:${area.branchAgentId ?? ''}`).join('|'),
    () => {
      if (isActive) paintPresence();
    },
  );
  watchCollection(
    sessionsCollection,
    (state) => [...watchBySessionId.keys()].map((id) => {
      const record = state.byId[id];
      return `${id}:${record?.state ?? ''}:${record?.agent ?? ''}:${record?.failureReason ?? ''}`;
    }).join('|'),
    () => {
      if (!isActive) return;
      paintPresence();
      dock?.refresh();
    },
  );
  onBoardSessionStatusChanged((sessionId) => {
    if (!isActive) {
      if (sessionId === studioCollection.state.shownSessionId || isBranchOfShownSession(sessionId)) staleRequests.add('dock');
      return;
    }
    if (watchBySessionId.has(sessionId)) paintPresence();
    if (sessionId !== studioCollection.state.shownSessionId && !isBranchOfShownSession(sessionId)) return;
    dock?.refresh();
  });
  onBoardSessionTraceChanged((sessionId) => {
    if (!isActive) {
      if (watchBySessionId.has(sessionId)) dirtyTraceSessionIds.add(sessionId);
      if (sessionId === studioCollection.state.shownSessionId) {
        staleRequests.add('dock');
        staleRequests.add('boxes');
      }
      if (isBranchOfShownSession(sessionId)) staleRequests.add('dock');
      return;
    }
    watchBySessionId.get(sessionId)?.feed.refresh();
    if (isBranchOfShownSession(sessionId)) return dock?.refresh();
    if (sessionId !== studioCollection.state.shownSessionId) return;
    dock?.refresh();
    requestBoxes();
  });
}

function activateBoardSessionView(): void {
  isActive = true;
  reportStudioShown(true);
  if (!parts) return;
  const host = mountBoardHost();
  if (host.parentElement !== parts.root) parts.root.replaceChildren(host);
  placeBoardTitle(null, false);
  seatOnHost();
  for (const [sessionId, watch] of watchBySessionId) {
    if (!dirtyTraceSessionIds.delete(sessionId)) continue;
    catchUpWatch(watch);
  }
  dirtyTraceSessionIds.clear();
  showStudio();
  requestDigestsIfStale();
  reopenSelectedBoard({ refreshReview: false });
}

function deactivateBoardSessionView(): void {
  isActive = false;
  reportStudioShown(false);
  if (boxesFlight !== null || missingMap !== null) {
    if (boxesFlight?.isEveryPathAsked) staleRequests.add('box-ids');
    boxesFlight = null;
    staleRequests.add('boxes');
  }
  digestsRequestSerial += 1;
  inFlightDigestsKey = null;
  missingMap = null;
  for (const watch of watchBySessionId.values()) watch.waits.close();
  ensuredAnchorId = null;
  closeMenu();
  parts?.inspector.closeMenu();
  if (parts) leaveBoardHost(parts.guest);
}

function refreshBoardSessionView(): void {
  if (!isActive) return;
  showStudio();
  syncBranches();
  paintPresence();
  if (!staleRequests.delete('dock')) return;
  dock?.refresh();
}

export const view: ViewModule<HTMLElement> = {
  mount: mountBoardSessionView,
  activate: activateBoardSessionView,
  deactivate: deactivateBoardSessionView,
  refresh: refreshBoardSessionView,
};
