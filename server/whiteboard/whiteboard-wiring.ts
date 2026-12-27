import path from 'node:path';

import { WHITEBOARD_LIMITS, boxIdOfEnd } from '../../shared/contracts/whiteboard.ts';
import { boardLinkUrl } from '../../shared/board-link.ts';
import type { Board, BoardRegion, BoardReview, BoardSummary, LinkStateOfBox, Op, ReadElement, WhiteboardAgentRequest } from '../../shared/contracts/whiteboard.ts';
import { OPERATOR_AUTHOR } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { Author } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { BoardTileService } from './board-tile-service.ts';
import { backdropOfBoard, elementPageOf, fitsOnePage } from '../../shared/contracts/whiteboard-tile-core.ts';
import { planSteps } from '../../shared/whiteboard-plan-core.ts';
import { changedSinceRefusalOf, changesForReader, isListedFor, markRead } from '../core/whiteboard-store-core.ts';
import { errorMessage } from '../../shared/text.ts';
import {
  DELETED_BOARD_TEXT, RENDERS_FOLDER_NAME, WHITEBOARDS_FOLDER_NAME,
  boardSnapshotOf, createWhiteboardContext, elementIdsNamedBy, noPutRefusal, operatorReplyOf, refusal,
} from './whiteboard-wiring-context.ts';
import type {
  BoardAgentRequest, OperatorReply, ProvisionalBoardNaming, WhiteboardCaller, WhiteboardLayouts, WhiteboardPort, WhiteboardReply, WhiteboardWiringContext, WhiteboardWiringOptions,
} from './whiteboard-wiring-context.ts';
import { createWhiteboardBoardStore } from './whiteboard-board-store.ts';
import type { WhiteboardBoardStore } from './whiteboard-board-store.ts';
import { createWhiteboardOps } from './whiteboard-ops.ts';
import type { WhiteboardOps } from './whiteboard-ops.ts';
import { createWhiteboardLinkSync } from './whiteboard-link-sync.ts';
import { createWhiteboardPlacement } from './whiteboard-placement.ts';

interface AgentFocus {
  region: BoardRegion;
  operatorView: BoardRegion | null;
}

type PageStart = { ok: true; offset: number } | { ok: false; reply: WhiteboardReply };
type WhiteboardLinkSync = ReturnType<typeof createWhiteboardLinkSync>;
type WhiteboardPlacement = ReturnType<typeof createWhiteboardPlacement>;

interface RoutingState {
  context: WhiteboardWiringContext;
  boardStore: WhiteboardBoardStore;
  ops: WhiteboardOps;
  linkSync: WhiteboardLinkSync;
  placement: WhiteboardPlacement;
  agentFocusBySessionId: Map<string, Map<string, AgentFocus>>;
  pagedFocusBySessionId: Map<string, Map<string, BoardRegion>>;
}

function isWholeBoardRead(board: Board, request: Extract<WhiteboardAgentRequest, { sub: 'get' }>): boolean {
  if (request.whole === true) return true;
  return request.region === undefined && request.cursor === undefined && fitsOnePage(board);
}

function pageStartOf(board: Board, cursor: string | undefined): PageStart {
  if (cursor === undefined) return { ok: true, offset: 0 };
  const [cursorVersion, cursorOffset] = cursor.split('.').map(Number);
  if (cursorVersion !== board.version) return { ok: false, reply: refusal(409, `the board changed since that page (it was version ${cursorVersion}, now ${board.version}), so its cursor no longer lines up; read again without cursor`) };
  return { ok: true, offset: cursorOffset ?? 0 };
}

function pageReplyOf(board: Board, elementIds: readonly string[], offset: number): { elements: ReadElement[]; nextCursor: string | null } {
  const { elements, nextOffset } = elementPageOf(board, elementIds, offset);
  return { elements, nextCursor: nextOffset === null ? null : `${board.version}.${nextOffset}` };
}

function boardLinkSentenceOf(context: WhiteboardWiringContext, boardId: string, boxIds: readonly string[]): string {
  if (context.dashboardOrigin === null) return '';
  const boardTitle = (context.recordsByBoardId.get(boardId)?.board.title ?? 'Board').replace(/[[\]\\]/g, '\\$&');
  return `end your message to the operator about this board with the Markdown link [${boardTitle}](${boardLinkUrl(context.dashboardOrigin(), boardId, boxIds)}) so they can jump to it`;
}

function withBoardLink(context: WhiteboardWiringContext, reply: WhiteboardReply, boardId: string, boxIds: readonly string[] = []): WhiteboardReply {
  const linkSentence = boardLinkSentenceOf(context, boardId, boxIds);
  const { body } = reply;
  if (!linkSentence || !body.ok) return reply;
  const isBoardReply = 'board' in body || ('version' in body && !('elements' in body));
  if (!isBoardReply) return reply;
  return { ...reply, body: { ...body, boardLinkNote: linkSentence } };
}

function withLinkToItsBoard(context: WhiteboardWiringContext, reply: WhiteboardReply): WhiteboardReply {
  if (!reply.body.ok || !('board' in reply.body)) return reply;
  return withBoardLink(context, reply, reply.body.board.id);
}

function focusFor(routingState: RoutingState, boardId: string, readerId: string, requested: BoardRegion | undefined): BoardRegion | null {
  const operatorView = routingState.context.tiles.operatorViewOf(boardId)?.view ?? null;
  const focusByBoardId = routingState.agentFocusBySessionId.get(readerId) ?? new Map<string, AgentFocus>();
  routingState.agentFocusBySessionId.set(readerId, focusByBoardId);
  if (requested) {
    focusByBoardId.set(boardId, { region: requested, operatorView });
    return requested;
  }
  const kept = focusByBoardId.get(boardId);
  if (kept && kept.operatorView === operatorView) return kept.region;
  focusByBoardId.delete(boardId);
  return operatorView;
}

async function linkedReviewFor(routingState: RoutingState, boardId: string, board: Board, options: { readsChanges: boolean; elementIds?: ReadonlySet<string> | null }, linkStates: LinkStateOfBox[]): Promise<BoardReview> {
  const review = await routingState.ops.reviewFor(routingState.context.recordsByBoardId.get(boardId)?.board ?? board, options);
  return { ...review, linkStates };
}

async function readBoard(routingState: RoutingState, boardId: string, readerId: string, request: Extract<WhiteboardAgentRequest, { sub: 'get' }>): Promise<WhiteboardReply> {
  const linkStates = await routingState.linkSync.syncLinks(boardId);
  const reply = await routingState.boardStore.changeRecord(boardId, async (record) => {
    const changes = changesForReader(record, readerId);
    const next = request.peek === true || record.cursorBySessionId[readerId] === record.board.version ? record : markRead(record, readerId);
    if (isWholeBoardRead(record.board, request)) return { ok: true, record: next, reply: { status: 200, body: { ok: true, board: boardSnapshotOf(record.board), changes } } };
    const pageStart = pageStartOf(record.board, request.cursor);
    if (!pageStart.ok) return { ok: false, reply: pageStart.reply };
    const pagedFocus = request.cursor === undefined || request.region ? null : routingState.pagedFocusBySessionId.get(readerId)?.get(boardId) ?? null;
    if (request.cursor !== undefined && !request.region && !pagedFocus) return { ok: false, reply: refusal(409, 'that cursor is not from a read of this board by this session; read again without cursor') };
    const region = await routingState.context.tiles.regionOf(record.board, pagedFocus ?? focusFor(routingState, boardId, readerId, request.region), true).catch((error: unknown) => {
      routingState.context.logger.warn(`[whiteboard] board ${boardId} could not be laid out for a read: ${errorMessage(error)}`);
      return null;
    });
    if (!region?.outline) return { ok: false, reply: refusal(503, 'the board layout could not be read; try again') };
    const pagedFocusByBoardId = routingState.pagedFocusBySessionId.get(readerId) ?? new Map<string, BoardRegion>();
    pagedFocusByBoardId.set(boardId, region.focus);
    routingState.pagedFocusBySessionId.set(readerId, pagedFocusByBoardId);
    const page = pageReplyOf(record.board, region.elementIds, pageStart.offset);
    return { ok: true, record: next, reply: { status: 200, body: { ok: true, board: routingState.boardStore.summaryOf(next, routingState.context.now()), outline: region.outline, focus: region.focus, ...page, changes } } };
  });
  if (request.review !== true || !reply.body.ok || !('changes' in reply.body)) return reply;
  const board = routingState.context.recordsByBoardId.get(boardId)?.board;
  if (!board) return reply;
  return { status: reply.status, body: { ...reply.body, review: await linkedReviewFor(routingState, boardId, board, { readsChanges: true }, linkStates) } };
}

async function queryBoard(routingState: RoutingState, boardId: string, query: Extract<WhiteboardAgentRequest, { sub: 'query' }>): Promise<WhiteboardReply> {
  const loading = await routingState.boardStore.loadedRecordOf(boardId);
  if (!loading.ok) return loading.reply;
  const { board } = loading.record;
  const pageStart = pageStartOf(board, query.cursor);
  if (!pageStart.ok) return pageStart.reply;
  if (query.ids) {
    const missingIds = query.ids.filter((elementId) => !board.elements.get(elementId));
    return { status: 200, body: { ok: true, version: board.version, ...pageReplyOf(board, query.ids, pageStart.offset), missingIds } };
  }
  if (query.region) {
    const region = await routingState.context.tiles.regionOf(board, query.region, false).catch((error: unknown) => {
      routingState.context.logger.warn(`[whiteboard] board ${boardId} could not be laid out for a query: ${errorMessage(error)}`);
      return null;
    });
    if (!region) return refusal(503, 'the board layout could not be read, so the query found nothing; try again');
    return { status: 200, body: { ok: true, version: board.version, ...pageReplyOf(board, region.elementIds, pageStart.offset), missingIds: [] } };
  }
  const matchedIds = await routingState.context.store.searchText(boardId, query.text ?? '', pageStart.offset + WHITEBOARD_LIMITS.readPage + 1).catch((error: unknown) => {
    routingState.context.logger.warn(`[whiteboard] text query on board ${boardId} failed: ${errorMessage(error)}`);
    return null;
  });
  if (!matchedIds) return refusal(503, 'the board text index could not be read, so the query found nothing; try again');
  return { status: 200, body: { ok: true, version: board.version, ...pageReplyOf(board, matchedIds, pageStart.offset), missingIds: [] } };
}

async function readDocOf(routingState: RoutingState, boardId: string, boxId: string): Promise<WhiteboardReply> {
  await routingState.linkSync.syncLinks(boardId);
  const loading = await routingState.boardStore.loadedRecordOf(boardId);
  if (!loading.ok) return loading.reply;
  const { board } = loading.record;
  const element = board.elements.get(boxId);
  const media = element?.kind === 'box' ? element.media : null;
  if (media?.kind !== 'doc' && media?.kind !== 'sheet') {
    return refusal(400, `${boxId} on board "${board.title}" holds no document or sheet; whiteboard doc reads a box whose media kind is doc or sheet`);
  }
  const text = await routingState.context.assets.readDocText(media);
  if (text === null) return refusal(404, `the document ${boxId} on board "${board.title}" shows is not stored any more`);
  return { status: 200, body: { ok: true, box: boxId, text } };
}

async function readPlanBoard(routingState: RoutingState, caller: WhiteboardCaller, boardRef: string): Promise<{ ok: true; board: Board; summary: BoardSummary } | { ok: false; reply: WhiteboardReply }> {
  await routingState.context.whenLoaded();
  const found = routingState.boardStore.findBoardId(boardRef, caller.project);
  if (!found.ok) return found;
  await routingState.boardStore.fileInProjectQueue(found.boardId, () => caller.project);
  const board = await routingState.boardStore.loadedBoardOf(found.boardId);
  const record = routingState.context.recordsByBoardId.get(found.boardId);
  if (board === null || !record) return { ok: false, reply: refusal(404, DELETED_BOARD_TEXT) };
  return { ok: true, board, summary: routingState.boardStore.summaryOf(record, routingState.context.now()) };
}

function boxIdsPutBy(context: WhiteboardWiringContext, boardId: string, ops: readonly Op[]): string[] {
  const board = context.recordsByBoardId.get(boardId)?.board;
  if (!board) return [];
  return [...new Set(ops.flatMap((op) => (op.op === 'add' || op.op === 'set' ? elementIdsNamedBy(op) : [])))].filter((elementId) => board.elements.get(elementId)?.kind === 'box');
}

async function handleAgent(routingState: RoutingState, caller: WhiteboardCaller, request: BoardAgentRequest): Promise<WhiteboardReply> {
  await routingState.context.whenLoaded();
  if (request.sub === 'new') return withLinkToItsBoard(routingState.context, await routingState.placement.createUnlessOnBoard(caller, request.title));
  if (request.sub === 'attach') return routingState.placement.attachMedia(caller, request.path);
  if (request.sub === 'show') return routingState.placement.showOnBoard(caller, request.path, { caption: request.caption?.trim() || null, isLinked: request.link === true, near: request.near ?? null });
  if (request.sub === 'list') {
    const nowMs = routingState.context.now();
    const listed = [...routingState.context.recordsByBoardId.values()].filter((record) => request.all === true || isListedFor(record, caller.project, nowMs));
    return { status: 200, body: { ok: true, boards: listed.map((record) => routingState.boardStore.summaryOf(record, nowMs)) } };
  }
  const found = routingState.boardStore.findBoardId(request.board, caller.project);
  if (!found.ok) return found.reply;
  if (request.sub !== 'delete') await routingState.boardStore.fileInProjectQueue(found.boardId, () => caller.project);
  const author: Author = { id: caller.id, name: caller.name };
  switch (request.sub) {
    case 'connect': return withBoardLink(routingState.context, await routingState.ops.connectBoard(found.boardId, caller.id, caller.project), found.boardId);
    case 'disconnect': return routingState.ops.disconnectBoard(found.boardId, caller.id);
    case 'get': return withBoardLink(routingState.context, await readBoard(routingState, found.boardId, caller.id, request), found.boardId);
    case 'query': return queryBoard(routingState, found.boardId, request);
    case 'put': return withBoardLink(routingState.context, await routingState.ops.reviewedPut(found.boardId, request.ops, author, { isAgentWritten: true }), found.boardId, boxIdsPutBy(routingState.context, found.boardId, request.ops));
    case 'doc': return readDocOf(routingState, found.boardId, request.box);
    case 'delete': return routingState.ops.deleteAgentBoard(found.boardId, caller);
  }
}

async function putWithoutReadCheck(routingState: RoutingState, caller: WhiteboardCaller, boardRef: string, ops: readonly Op[]): Promise<WhiteboardReply> {
  await routingState.context.whenLoaded();
  const found = routingState.boardStore.findBoardId(boardRef, caller.project);
  if (!found.ok) return found.reply;
  await routingState.boardStore.fileInProjectQueue(found.boardId, () => caller.project);
  return routingState.ops.reviewedPut(found.boardId, ops, { id: caller.id, name: caller.name }, { isAgentWritten: false });
}

function isSlideBox(board: Board, boxId: string | null): boxId is string {
  const element = boxId ? board.elements.get(boxId) : undefined;
  return element?.kind === 'box' && element.shape !== 'note';
}

async function slideChainReplyOf(context: WhiteboardWiringContext, board: Board): Promise<OperatorReply> {
  const wires = [...board.elements.valuesOfKind('wire')].flatMap((wire) => {
    const from = boxIdOfEnd(wire.from);
    const to = boxIdOfEnd(wire.to);
    return isSlideBox(board, from) && isSlideBox(board, to) && from !== to ? [{ from, to }] : [];
  });
  const boxIds = [...new Set(wires.flatMap(({ from, to }) => [from, to]))];
  try {
    const pins = await context.tiles.pinPositionsOf(board, boxIds);
    const boxes = boxIds.flatMap((id) => {
      const laidOut = pins.laidOutBoxOf(id);
      return laidOut ? [{ id, rect: { x: laidOut.x, y: laidOut.y, width: laidOut.width, height: laidOut.height } }] : [];
    });
    return { ok: true, error: null, slides: { boxes, wires } };
  } catch (error: unknown) {
    context.logger.warn(`[whiteboard] board ${board.id} could not locate its slides: ${errorMessage(error)}`);
    return { ok: false, error: 'Glimmervoid could not lay out the board to find its slides.' };
  }
}

function buildHandleOperator(routingState: RoutingState): WhiteboardPort['handleOperator'] {
  const runCommand = async (boardId: string, command: (foundBoardId: string) => Promise<WhiteboardReply>): Promise<OperatorReply> => {
    await routingState.context.whenLoaded();
    const found = routingState.boardStore.findBoardId(boardId, null);
    if (!found.ok) return operatorReplyOf(found.reply);
    return operatorReplyOf(await command(found.boardId));
  };
  return {
    create: async (title) => {
      await routingState.context.whenLoaded();
      return operatorReplyOf(await routingState.context.globalBoardQueue.run(() => routingState.boardStore.openOrCreateGlobalBoard(title)));
    },
    put: (boardId, ops, expected) => runCommand(boardId, (foundBoardId) => routingState.ops.putOps(foundBoardId, ops, OPERATOR_AUTHOR, expected ? (recordBefore, afterById) => changedSinceRefusalOf(recordBefore, expected, afterById) : noPutRefusal)),
    remove: (boardId) => runCommand(boardId, routingState.boardStore.removeBoard),
    get: (boardId) => runCommand(boardId, async (foundBoardId) => {
      await routingState.linkSync.syncLinks(foundBoardId);
      const loading = await routingState.boardStore.loadedRecordOf(foundBoardId);
      if (!loading.ok) return loading.reply;
      return { status: 200, body: { ok: true, board: boardSnapshotOf(loading.record.board), changes: [] } };
    }),
    review: async (boardId) => {
      await routingState.context.whenLoaded();
      const loading = await routingState.boardStore.loadedRecordOf(boardId);
      if (!loading.ok) return operatorReplyOf(loading.reply);
      const linkStates = await routingState.linkSync.syncLinks(boardId);
      return { ok: true, error: null, review: await linkedReviewFor(routingState, boardId, loading.record.board, { readsChanges: true }, linkStates) };
    },
    slides: async (boardId) => {
      await routingState.context.whenLoaded();
      const loading = await routingState.boardStore.loadedRecordOf(boardId);
      if (!loading.ok) return operatorReplyOf(loading.reply);
      return slideChainReplyOf(routingState.context, loading.record.board);
    },
    locate: async (boardId, boxIds) => {
      await routingState.context.whenLoaded();
      const rectByBoxId = await routingState.placement.boxRectsOf(boardId, boxIds).catch((error: unknown) => {
        routingState.context.logger.warn(`[whiteboard] board ${boardId} could not locate the boxes a board link names: ${errorMessage(error)}`);
        return null;
      });
      if (!rectByBoxId) return { ok: false, error: 'Glimmervoid could not lay out the board to find those cards.' };
      return { ok: true, error: null, located: Object.entries(rectByBoxId).map(([id, rect]) => ({ id, rect })) };
    },
    connect: (boardId, sessionId) => runCommand(boardId, (foundBoardId) => routingState.ops.attachBoard(foundBoardId, sessionId)),
    disconnect: (boardId, sessionId) => runCommand(boardId, (foundBoardId) => routingState.ops.disconnectBoard(foundBoardId, sessionId)),
    saveLinkedDoc: routingState.linkSync.saveLinkedDocOf,
    detach: (boardId, sessionId) => runCommand(boardId, (foundBoardId) => routingState.ops.detachBoard(foundBoardId, sessionId)),
  };
}

function buildLayouts(routingState: RoutingState): WhiteboardLayouts {
  const { context, boardStore, placement } = routingState;
  return {
    rendersRoot: path.join(context.boardsRoot, RENDERS_FOLDER_NAME),
    isBoardDeleted: (boardId) => context.deletedBoardIds.has(boardId),
    findBoardId: async (ref, callerProject) => { await context.whenLoaded(); return boardStore.findBoardId(ref, callerProject); },
    readingOf: async (boardId) => {
      const board = await boardStore.loadedBoardOf(boardId);
      if (!board) return null;
      const summary = await context.tiles.summaryOf(board);
      return { title: board.title, version: board.version, plan: planSteps(board), layoutWarnings: summary.warnings };
    },
    summaryOf: async (boardId) => { const board = await boardStore.loadedBoardOf(boardId); return board ? context.tiles.summaryOf(board) : null; },
    boxRectsOf: placement.boxRectsOf,
    pictureImagesOf: async (boardId, options) => { const board = await boardStore.loadedBoardOf(boardId); return board ? context.tiles.pictureImagesOf(board, options) : null; },
    pictureOf: async (boardId, dataUriByAssetId, options) => { const board = await boardStore.loadedBoardOf(boardId); return board ? context.tiles.pictureOf(board, dataUriByAssetId, options) : null; },
  };
}

function buildTilesOnFirstUse(context: WhiteboardWiringContext, boardStore: WhiteboardBoardStore): WhiteboardPort['tiles'] {
  const sendBackdropAfterWarming = async (...[viewer, request, openSteps]: Parameters<BoardTileService['view']>): Promise<void> => {
    const loading = await boardStore.loadedRecordOf(request.boardId);
    if (!loading.ok) return;
    await context.tiles.hold(loading.record.board).catch((error: unknown) => context.logger.warn(`[whiteboard] board ${request.boardId} could not be readied for its first edit: ${errorMessage(error)}`));
    if (!backdropOfBoard(loading.record.board) || !context.tiles.isViewing(viewer, request.boardId)) return;
    const latestView = context.tiles.operatorViewOf(request.boardId);
    await context.tiles.view(viewer, latestView ? { ...request, view: latestView.view, lod: latestView.lod, scale: latestView.scale } : request, openSteps);
  };
  return {
    view: async (viewer, request) => {
      const openSteps = context.openStepLogs.openStepLogOf(request.boardId);
      await context.whenLoaded();
      openSteps.mark('heads ready');
      if (await context.tiles.viewCached(viewer, request, openSteps)) {
        openSteps.logIfBoardLoaded(false);
        void sendBackdropAfterWarming(viewer, request, openSteps).catch((error: unknown) => context.logger.warn(`[whiteboard] backdrop for board ${request.boardId} could not be sent after warming: ${errorMessage(error)}`));
        return;
      }
      openSteps.mark('saved layout tried');
      const startsLoad = context.unloadedBoardIds.has(request.boardId) && !context.loadingByBoardId.has(request.boardId);
      await boardStore.loadedRecordOf(request.boardId, startsLoad ? openSteps : undefined);
      if (startsLoad) openSteps.mark('board record built');
      await context.tiles.view(viewer, request, openSteps);
      openSteps.logIfBoardLoaded(startsLoad);
    },
    forget: context.tiles.forget,
    operatorViewOf: context.tiles.operatorViewOf,
  };
}

function createWhiteboardWiring(options: WhiteboardWiringOptions): WhiteboardPort {
  const context = createWhiteboardContext(options);
  let linkSync: WhiteboardLinkSync;
  let ops: WhiteboardOps;
  let placement: WhiteboardPlacement;
  const boardStore = createWhiteboardBoardStore(context, {
    onBoardCommitted: (before, after) => linkSync.onBoardCommitted(before, after),
    onBoardDeleted: async (board, isKeeper) => {
      placement.forgetBoardArea(board.id);
      await ops.unmarkShared(board.id);
      await linkSync.onBoardDeleted(board, isKeeper);
    },
    isLinkedFolderKeeper: (board) => linkSync.isLinkedFolderKeeper(board),
    releaseAttachmentsTo: (boardIds) => ops.releaseAttachmentsTo(boardIds),
  });
  ops = createWhiteboardOps(context, boardStore, {
    isFamilyOf: (sessionId) => placement.isFamilyOf(sessionId),
    boardSharingLinkedFolderOf: (before, after) => linkSync.boardSharingLinkedFolderOf(before, after),
  });
  linkSync = createWhiteboardLinkSync(context, boardStore, ops);
  placement = createWhiteboardPlacement(context, boardStore, ops, {
    linkRootOf: (board) => linkSync.linkRootOf(board),
    withBoardLink: (reply, boardId, boxIds) => withBoardLink(context, reply, boardId, boxIds),
  });
  const loaded = Promise.all([boardStore.loadBoards(), context.assets.loaded, ops.loadAttachments(), placement.loadSessionAreas()]).then(boardStore.sweepUnusedAssets).then(() => {});
  context.setLoaded(loaded);
  const routingState: RoutingState = { context, boardStore, ops, linkSync, placement, agentFocusBySessionId: new Map(), pagedFocusBySessionId: new Map() };
  const forgetClosedSessions = async (isClosedSession: (sessionId: string) => boolean): Promise<void> => {
    await loaded;
    placement.forgetAnnouncementsFor(isClosedSession);
    await ops.forgetClosedSessions(isClosedSession);
  };
  return {
    loaded, assets: context.assets,
    handleAgent: (caller, request) => handleAgent(routingState, caller, request),
    layoutChecksOf: placement.layoutChecksOf, layoutFreshnessOf: placement.layoutFreshnessOf,
    putWithoutReadCheck: (caller, boardRef, putOperations) => putWithoutReadCheck(routingState, caller, boardRef, putOperations),
    boardOf: boardStore.loadedBoardOf, boxRectsOf: placement.boxRectsOf,
    readPlanBoard: (caller, boardRef) => readPlanBoard(routingState, caller, boardRef),
    handleOperator: buildHandleOperator(routingState),
    retitleProvisionalBoard: placement.retitleProvisionalBoard,
    forgetSession: (sessionId) => {
      context.writtenIdsByBoardIdBySessionId.delete(sessionId);
      routingState.agentFocusBySessionId.delete(sessionId);
      routingState.pagedFocusBySessionId.delete(sessionId);
      placement.forgetAnnouncementsFor((connectedSessionId) => connectedSessionId === sessionId);
      return forgetClosedSessions((connectedSessionId) => connectedSessionId === sessionId);
    },
    forgetClosedSessions, fileUnfiledBoards: boardStore.fileUnfiledBoards,
    followLinkedFolders: linkSync.followLinkedFolders, stopFollowingLinkedFolders: linkSync.stopFollowingLinkedFolders,
    close: async () => {
      linkSync.stopFollowingLinkedFolders();
      await loaded.catch((error: unknown) => context.logger.warn(`[whiteboard] board load ended with an error during close: ${errorMessage(error)}`));
      await boardStore.waitForReread();
      await Promise.all([context.store.close(), context.tiles.close()]);
    },
    takeBoardNotice: placement.takeBoardNotice, snapshotMessage: boardStore.snapshotMessage,
    tiles: buildTilesOnFirstUse(context, boardStore), layouts: buildLayouts(routingState),
  };
}

export { createWhiteboardWiring, WHITEBOARDS_FOLDER_NAME };
export type { ProvisionalBoardNaming, WhiteboardLayouts, WhiteboardPort, WhiteboardReply };
