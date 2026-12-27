import fsp from 'node:fs/promises';
import path from 'node:path';

import { BOARD_DOC_CAP_BYTES, BOARD_WORKBOOK_MIME, BoardSessionAreas, WHITEBOARD_LIMITS } from '../../shared/contracts/whiteboard.ts';
import type { Board, BoardRecord, BoxMedia, Near } from '../../shared/contracts/whiteboard.ts';
import type { Author } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { Rect } from '../../shared/whiteboard-layout-core.ts';
import type { LayoutSummary } from './board-tile-service.ts';
import {
  EMPTY_BOARD_ORIGIN, boardNoticeFor, globalBoardIdsInJoinOrder, ownShownCardIdsOf, pickShowBoardId, shownBoxOp, shownCardUpdateRefusalOf, unreadChangeRefusalOf,
} from '../core/whiteboard-store-core.ts';
import type { ShownCard } from '../core/whiteboard-store-core.ts';
import { BOARD_LAYOUT_CHECK_ID, VERIFICATION_OUTPUT_TAIL_BYTES } from '../../shared/contracts/verification.ts';
import type { CheckOutcome } from '../../shared/contracts/verification.ts';
import { createJsonStateStore } from '../json-file.ts';
import { createSerialQueue } from '../spawn-gate.ts';
import { errorMessage } from '../../shared/text.ts';
import type { UnloadedReference } from './page-bundle.ts';
import { readPageTitle, SHOWN_SNIFF_BYTES } from '../core/shown-files-core.ts';
import { isLinkableMediaKind } from '../../shared/contracts/whiteboard-link-core.ts';
import {
  DAMAGED_BOARD_TEXT, GLIMMERVOID_AUTHOR, PUT_GUIDE,
  refusal, withUnloadedNote,
} from './whiteboard-wiring-context.ts';
import type { WhiteboardCaller, WhiteboardReply, WhiteboardWiringContext } from './whiteboard-wiring-context.ts';
import { GLOBAL_BOARD_PIN_UNREADABLE_TEXT } from './whiteboard-board-store.ts';
import type { WhiteboardBoardStore } from './whiteboard-board-store.ts';
import type { WhiteboardOps } from './whiteboard-ops.ts';

const BOARD_LAYOUT_BUILT_IN_COMMAND = 'board layout (built in)';
const OWN_CARD_REACH = 1200;
const SESSION_AREA_WIDTH = 2400;
const SESSION_AREA_GAP = 160;
const SESSION_AREA_REACH = 1_000_000;
const SESSION_AREAS_FILENAME = 'session-areas.state';
const ALL_PROSE_MARKDOWN_NOTE = 'This card is all prose, which reads no better on the board than in chat: if it is a plan or context, draw it instead (boxes and wires, a table, a diagram); keep Markdown for a draft the operator reads or edits.';
const MARKDOWN_VISUAL_PATTERN = /^[ \t]*\|.*\|[ \t]*$|!\[[^\]\n]*\]\(|^[ \t]*(```|~~~)|<(img|svg|table|figure)\b/im;

interface PlacementHooks {
  linkRootOf: (board: Board) => string | null;
  withBoardLink: (reply: WhiteboardReply, boardId: string, boxIds?: readonly string[]) => WhiteboardReply;
}

type ShowOptions = { caption: string | null; isLinked: boolean; near: Near | null };

const parseSessionAreas = (parsedInput: unknown) => BoardSessionAreas.safeParse(parsedInput).data ?? null;

interface PlacementState {
  context: WhiteboardWiringContext;
  boardStore: WhiteboardBoardStore;
  ops: WhiteboardOps;
  hooks: PlacementHooks;
  announcedVersionByBoardIdBySessionId: Map<string, Map<string, number>>;
  areaLeftByRootSessionIdByBoardId: Map<string, Map<string, number>>;
  rootIdBySessionId: Map<string, string>;
  sessionAreaStore: ReturnType<typeof createJsonStateStore<ReturnType<typeof parseSessionAreas>>>;
  sessionAreaWriteQueue: ReturnType<typeof createSerialQueue>;
}

async function isAllProseMarkdown(sourcePath: string): Promise<boolean> {
  const text = await fsp.readFile(sourcePath, 'utf8').catch(() => null);
  return text !== null && !MARKDOWN_VISUAL_PATTERN.test(text.slice(0, BOARD_DOC_CAP_BYTES));
}

function attachedMediaUse(media: BoxMedia): string {
  if (media.kind === 'doc') return 'to show the operator the document, which they can edit and save on the board';
  if (media.mime === BOARD_WORKBOOK_MIME) return 'to show the operator the workbook as a table, which they can open in a read-only grid with a tab per sheet';
  if (media.kind === 'sheet') return 'to show the operator the sheet as a table, which they can open in a grid, edit and save on the board';
  if (media.kind === 'deck') return 'to show the operator the deck, which they open on the board to read slide by slide and download';
  if (media.kind === 'image' || media.hasPreview) return 'to draw it';
  if (media.kind === 'page') return 'to show the operator the live page; whiteboard view and render draw it as the page looks, with no network so keep its scripts in its own files, when this machine has Chrome, Edge, Brave or Chromium installed, else as a labelled placeholder';
  return 'to show it as a labelled placeholder until live playback ships';
}

function persistSessionAreas(placementState: PlacementState): Promise<boolean> {
  return placementState.sessionAreaWriteQueue.run(() => {
    const areas = {
      areaLeftByRootSessionIdByBoardId: Object.fromEntries([...placementState.areaLeftByRootSessionIdByBoardId].map(([boardId, areaLefts]) => [boardId, Object.fromEntries(areaLefts)])),
      rootIdBySessionId: Object.fromEntries(placementState.rootIdBySessionId),
    };
    return placementState.sessionAreaStore.write(areas, () => `${JSON.stringify(areas, null, 2)}\n`);
  });
}

async function layoutWarningsWrittenBy(placementState: PlacementState, sessionId: string): Promise<string[]> {
  const writtenByBoardId = placementState.context.writtenIdsByBoardIdBySessionId.get(sessionId);
  if (!writtenByBoardId) return [];
  const boardWarnings = await Promise.all([...writtenByBoardId].map(async ([boardId, written]) => {
    const board = await placementState.boardStore.loadedBoardOf(boardId);
    if (!board) return [];
    const warnings = await placementState.context.tiles.warningsNamingOf(board, [...written]);
    return warnings.map((warning) => `board "${board.title}": ${warning}`);
  }));
  return boardWarnings.flat();
}

function layoutFreshnessOf(context: WhiteboardWiringContext, sessionId: string): string {
  const writtenByBoardId = context.writtenIdsByBoardIdBySessionId.get(sessionId);
  if (!writtenByBoardId) return '';
  return [...writtenByBoardId].map(([boardId, written]) => `${boardId}@${context.recordsByBoardId.get(boardId)?.board.version ?? 'gone'}:${written.size}`).join(',');
}

async function layoutChecksOf(placementState: PlacementState, sessionId: string): Promise<CheckOutcome[]> {
  await placementState.context.whenLoaded();
  if (!placementState.context.writtenIdsByBoardIdBySessionId.has(sessionId)) return [];
  const readOnce = () => layoutWarningsWrittenBy(placementState, sessionId).then((warnings) => ({ ok: true as const, warnings }), (error: unknown) => ({ ok: false as const, reason: errorMessage(error) }));
  const firstRead = await readOnce();
  const read = firstRead.ok ? firstRead : await readOnce();
  if (!read.ok) return [{ id: BOARD_LAYOUT_CHECK_ID, command: BOARD_LAYOUT_BUILT_IN_COMMAND, status: 'skipped', exitCode: null, outputTail: `the board layout could not be read: ${read.reason}`.slice(-VERIFICATION_OUTPUT_TAIL_BYTES) }];
  const { warnings } = read;
  const outputTail = warnings.length === 0 ? 'no layout warning names an element this session wrote' : `${warnings.join('\n')}\nfix each with whiteboard put, then check again`;
  return [{ id: BOARD_LAYOUT_CHECK_ID, command: BOARD_LAYOUT_BUILT_IN_COMMAND, status: warnings.length === 0 ? 'pass' : 'fail', exitCode: null, outputTail: outputTail.slice(-VERIFICATION_OUTPUT_TAIL_BYTES) }];
}

function takeBoardNotice(placementState: PlacementState, sessionId: string): string | null {
  const announcedVersionByBoardId = placementState.announcedVersionByBoardIdBySessionId.get(sessionId) ?? new Map<string, number>();
  placementState.announcedVersionByBoardIdBySessionId.set(sessionId, announcedVersionByBoardId);
  const notice = boardNoticeFor([...placementState.context.recordsByBoardId.values()], sessionId, announcedVersionByBoardId);
  for (const { boardId, version } of notice?.announced ?? []) announcedVersionByBoardId.set(boardId, version);
  return notice?.text ?? null;
}

async function attachMedia(context: WhiteboardWiringContext, caller: WhiteboardCaller, requestedPath: string): Promise<WhiteboardReply> {
  const ingested = await context.assets.ingestFile(path.resolve(caller.cwd ?? context.boardsRoot, requestedPath), caller.id);
  if (!ingested.ok) return refusal(ingested.status, ingested.error);
  const note = withUnloadedNote(`put a box with "media":${JSON.stringify({ ...ingested.media, alt: '<what it shows>' })} ${attachedMediaUse(ingested.media)}`, ingested.unloaded);
  return { status: 200, body: { ok: true, media: ingested.media, note } };
}

async function pageTitleOf(sourcePath: string): Promise<string | null> {
  const handle = await fsp.open(sourcePath, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const firstChunk = Buffer.alloc(SHOWN_SNIFF_BYTES);
    const { bytesRead } = await handle.read(firstChunk, 0, SHOWN_SNIFF_BYTES, 0);
    return readPageTitle(firstChunk.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

function ancestorIdsOf(context: WhiteboardWiringContext, sessionId: string): string[] {
  const ancestorIds: string[] = [];
  let parentId = context.parentIdOf(sessionId);
  while (parentId !== null && parentId !== sessionId && !ancestorIds.includes(parentId)) {
    ancestorIds.push(parentId);
    parentId = context.parentIdOf(parentId);
  }
  return ancestorIds;
}

function rootSessionIdOf(placementState: PlacementState, sessionId: string): string {
  const ancestorIds = ancestorIdsOf(placementState.context, sessionId);
  const savedRootId = [sessionId, ...ancestorIds].map((familyId) => placementState.rootIdBySessionId.get(familyId)).find((rootId) => rootId !== undefined);
  return savedRootId ?? ancestorIds.at(-1) ?? sessionId;
}

async function rememberRootOf(placementState: PlacementState, sessionId: string): Promise<void> {
  await placementState.sessionAreaStore.load();
  const rootId = rootSessionIdOf(placementState, sessionId);
  if (rootId === sessionId || placementState.rootIdBySessionId.get(sessionId) === rootId) return;
  placementState.rootIdBySessionId.set(sessionId, rootId);
  await persistSessionAreas(placementState);
}

function isSharedWithOtherSessions(placementState: PlacementState, record: BoardRecord, sessionId: string): boolean {
  const ownRootId = rootSessionIdOf(placementState, sessionId);
  const isOther = (otherId: string | null | undefined) => typeof otherId === 'string' && rootSessionIdOf(placementState, otherId) !== ownRootId;
  if (isOther(record.createdBy) || Object.keys(record.cursorBySessionId).some(isOther)) return true;
  return [...record.board.elements.values()].some((element) => element.kind === 'box' && element.media?.source?.from === 'file' && isOther(element.media.source.sessionId));
}

function isFamilyOf(placementState: PlacementState, sessionId: string): (otherId: string) => boolean {
  const rootId = rootSessionIdOf(placementState, sessionId);
  return (otherId) => rootSessionIdOf(placementState, otherId) === rootId;
}

function ownBoardOf(placementState: PlacementState, sessionId: string): BoardRecord | null {
  const attached = placementState.ops.attachedRecordOf(sessionId);
  if (attached) return attached;
  const pickedBoardId = pickShowBoardId([...placementState.context.recordsByBoardId.values()].filter((record) => record.board.archivedAt === null), sessionId);
  return pickedBoardId === null ? null : placementState.context.recordsByBoardId.get(pickedBoardId) ?? null;
}

function sessionBoardOf(placementState: PlacementState, sessionId: string): BoardRecord | null {
  const ancestorIds = ancestorIdsOf(placementState.context, sessionId);
  if (ancestorIds.length === 0) return ownBoardOf(placementState, sessionId);
  return placementState.ops.attachedRecordOf(sessionId) ?? ancestorIds.map((ancestorId) => ownBoardOf(placementState, ancestorId)).find((board) => board !== null) ?? ownBoardOf(placementState, sessionId);
}

function createFamilyBoardFor(placementState: PlacementState, caller: WhiteboardCaller, title: string): Promise<WhiteboardReply> {
  const rootAncestorId = ancestorIdsOf(placementState.context, caller.id).at(-1);
  if (rootAncestorId === undefined) return placementState.boardStore.createBoardFor(caller, title, { project: null });
  const rootAncestor: WhiteboardCaller = { id: rootAncestorId, name: caller.name, project: placementState.context.projectOf(rootAncestorId) ?? caller.project };
  return placementState.boardStore.createBoardFor(rootAncestor, title, { alsoConnectedSessionIds: [caller.id], project: null });
}

async function reserveArea(placementState: PlacementState, boardId: string, sessionId: string, areaLeftWhenFirst: number): Promise<number> {
  await rememberRootOf(placementState, sessionId);
  const areaLeftByRootId = placementState.areaLeftByRootSessionIdByBoardId.get(boardId) ?? new Map<string, number>();
  placementState.areaLeftByRootSessionIdByBoardId.set(boardId, areaLeftByRootId);
  const rootId = rootSessionIdOf(placementState, sessionId);
  const reserved = areaLeftByRootId.get(rootId);
  if (reserved !== undefined) return reserved;
  const areaLeft = Math.round(Math.max(areaLeftWhenFirst, ...[...areaLeftByRootId.values()].map((otherLeft) => otherLeft + SESSION_AREA_WIDTH)));
  areaLeftByRootId.set(rootId, areaLeft);
  await persistSessionAreas(placementState);
  return areaLeft;
}

function otherAreaRectsOf(placementState: PlacementState, boardId: string, sessionId: string): Rect[] {
  const rootId = rootSessionIdOf(placementState, sessionId);
  return [...placementState.areaLeftByRootSessionIdByBoardId.get(boardId) ?? []].flatMap(([otherRootId, areaLeft]) => (otherRootId === rootId ? [] : [{ x: areaLeft, y: -SESSION_AREA_REACH, width: SESSION_AREA_WIDTH, height: 2 * SESSION_AREA_REACH }]));
}

function drawnStrokeRectOf(board: Board, elementId: string, pinnedOffsetY: number): Rect[] {
  const element = board.elements.get(elementId);
  if (element?.kind !== 'stroke') return [];
  const xs = element.points.filter((_, index) => index % 2 === 0);
  const ys = element.points.filter((_, index) => index % 2 === 1);
  const halfWidth = (element.width ?? 3) / 2;
  const left = Math.min(...xs) - halfWidth;
  const top = Math.min(...ys) - halfWidth + pinnedOffsetY;
  return [{ x: left, y: top, width: Math.max(...xs) + halfWidth - left, height: Math.max(...ys) + halfWidth + pinnedOffsetY - top }];
}

async function drawnRectsIn(context: WhiteboardWiringContext, board: Board, view: Rect, pinnedOffsetY: number): Promise<Rect[] | null> {
  try {
    const { elementIds } = await context.tiles.regionOf(board, view, false);
    const pins = await context.tiles.pinPositionsOf(board, elementIds);
    return elementIds.flatMap((elementId) => pins.laidOutBoxOf(elementId) ?? drawnStrokeRectOf(board, elementId, pinnedOffsetY));
  } catch (error: unknown) {
    context.logger.warn(`[whiteboard] board ${board.id} could not read what the operator's view holds to place a shown file: ${errorMessage(error)}`);
    return null;
  }
}

async function areaOriginFor(placementState: PlacementState, board: Board, sessionId: string, { bounds, pinnedOffsetY }: LayoutSummary['chrome']): Promise<{ x: number; y: number }> {
  const contentRight = board.elements.size === 0 ? EMPTY_BOARD_ORIGIN.x : bounds.x + bounds.width + SESSION_AREA_GAP;
  const areaLeft = await reserveArea(placementState, board.id, sessionId, contentRight);
  const top = { x: areaLeft, y: Math.round(EMPTY_BOARD_ORIGIN.y + pinnedOffsetY) };
  const boxesAtTop = await drawnRectsIn(placementState.context, board, { ...top, width: SESSION_AREA_WIDTH, height: OWN_CARD_REACH }, pinnedOffsetY);
  if (boxesAtTop?.length === 0) return top;
  return { x: areaLeft, y: Math.round(bounds.y + bounds.height + SESSION_AREA_GAP) };
}

async function boxNear(context: WhiteboardWiringContext, board: Board, boxId: string, pinnedOffsetY: number): Promise<{ rect: Rect; boxesNear: Rect[] } | null> {
  const rect = await context.tiles.pinPositionsOf(board, [boxId]).then((pins) => pins.laidOutBoxOf(boxId) ?? null, () => null);
  if (!rect) return null;
  const region = { x: rect.x - OWN_CARD_REACH, y: rect.y - OWN_CARD_REACH, width: rect.width + 2 * OWN_CARD_REACH, height: rect.height + 2 * OWN_CARD_REACH };
  const boxesNear = await drawnRectsIn(context, board, region, pinnedOffsetY);
  return boxesNear ? { rect, boxesNear } : null;
}

async function ownCardNear(context: WhiteboardWiringContext, board: Board, sessionId: string, pinnedOffsetY: number): Promise<{ rect: Rect; boxesNear: Rect[] } | null> {
  const newestOwnCardId = ownShownCardIdsOf(board, sessionId).at(-1);
  return newestOwnCardId === undefined ? null : boxNear(context, board, newestOwnCardId, pinnedOffsetY);
}

function newestWrittenBoxIdOf(context: WhiteboardWiringContext, board: Board, sessionId: string): string | null {
  const writtenIds = [...context.writtenIdsByBoardIdBySessionId.get(sessionId)?.get(board.id) ?? []];
  return writtenIds.findLast((elementId) => board.elements.get(elementId)?.kind === 'box') ?? null;
}

async function joinGlobalBoard(placementState: PlacementState, caller: WhiteboardCaller): Promise<WhiteboardReply | null> {
  if (!await placementState.boardStore.readGlobalBoardPin()) return refusal(503, GLOBAL_BOARD_PIN_UNREADABLE_TEXT);
  const rootId = rootSessionIdOf(placementState, caller.id);
  await placementState.sessionAreaStore.load();
  const boardIds = globalBoardIdsInJoinOrder(placementState.context.recordsByBoardId.values(), placementState.context.now(), placementState.boardStore.pinnedGlobalBoardId());
  for (const boardId of boardIds) {
    const loading = await placementState.boardStore.loadedRecordOf(boardId);
    if (!loading.ok && loading.reply.status === 503) return loading.reply;
    if (!loading.ok) continue;
    const sharedBefore = await placementState.ops.sharedStateOf(boardId);
    if (!await placementState.ops.markShared(boardId)) return refusal(503, `that board "${loading.record.board.title}" is shared could not be saved, so nothing changed; try again`);
    const alsoConnectedSessionIds = rootId !== caller.id && placementState.context.projectOf(rootId) !== null ? [rootId] : [];
    const joined = await placementState.ops.connectBoard(boardId, caller.id, caller.project, { isAutoJoin: true, alsoConnectedSessionIds });
    if (joined.status === 404) continue;
    if (joined.status !== 200 && sharedBefore === 'unshared') await placementState.ops.unmarkShared(boardId);
    if (joined.status === 200) await placementState.boardStore.pinGlobalBoard(boardId);
    return joined;
  }
  return null;
}

function joinOrCreateBoardFor(placementState: PlacementState, caller: WhiteboardCaller, title: string): Promise<{ reply: WhiteboardReply; isCreated: boolean }> {
  return placementState.context.globalBoardQueue.run(async () => {
    const sessionBoard = sessionBoardOf(placementState, caller.id);
    const isOnHealthyBoard = sessionBoard !== null && (await placementState.boardStore.loadedRecordOf(sessionBoard.board.id)).ok;
    const joined = isOnHealthyBoard ? await placementState.ops.connectBoard(sessionBoard.board.id, caller.id, caller.project, { isAutoJoin: true }) : await joinGlobalBoard(placementState, caller);
    if (joined) return { reply: joined, isCreated: false };
    const reply = await createFamilyBoardFor(placementState, caller, title);
    if (!reply.body.ok || !('board' in reply.body)) return { reply, isCreated: true };
    await placementState.boardStore.pinGlobalBoard(reply.body.board.id);
    await reserveArea(placementState, reply.body.board.id, caller.id, EMPTY_BOARD_ORIGIN.x);
    return { reply, isCreated: true };
  });
}

async function joinOrCreateForNew(placementState: PlacementState, caller: WhiteboardCaller, title: string): Promise<WhiteboardReply> {
  const { reply, isCreated } = await joinOrCreateBoardFor(placementState, caller, title);
  if (isCreated || !reply.body.ok || !('board' in reply.body)) return reply;
  const boardId = reply.body.board.id;
  const loading = await placementState.boardStore.loadedRecordOf(boardId);
  if (!loading.ok) return reply;
  const { board } = loading.record;
  const layout = await placementState.context.tiles.summaryOf(board).catch(() => null);
  if (!layout) return reply;
  const origin = await areaOriginFor(placementState, board, caller.id, layout.chrome);
  const at = `{"x":${origin.x},"y":${Math.round(origin.y - layout.chrome.pinnedOffsetY)}}`;
  const note = `every Glimmervoid session shares board "${board.title}" (${boardId}), so no new board was made and this session is now on it; draw in an area of its own from place {"at":${at}} rightward, put a frame titled for this work around it, and leave other sessions' areas alone. ${PUT_GUIDE}`;
  return { ...reply, body: { ...reply.body, note } };
}

function whyNoNewBoardFor(placementState: PlacementState, caller: WhiteboardCaller, sessionBoard: BoardRecord): string {
  const { title: boardTitle, id } = sessionBoard.board;
  const boardNamed = `board "${boardTitle}" (${id})`;
  const drawOnIt = `so no new board was made; draw on it with whiteboard get ${id} and whiteboard put`;
  if (sessionBoard === placementState.ops.attachedRecordOf(caller.id)) return `the operator opened ${boardNamed} beside this session, ${drawOnIt}`;
  if (ancestorIdsOf(placementState.context, caller.id).length > 0) return `the session that spawned this one is on ${boardNamed}, where the operator sees it, and a spawned session draws only there, ${drawOnIt}`;
  return `this session is already on ${boardNamed}, ${drawOnIt}; a project has one board, so draw in an area of your own`;
}

async function createUnlessOnBoard(placementState: PlacementState, caller: WhiteboardCaller, title: string): Promise<WhiteboardReply> {
  const sessionBoard = sessionBoardOf(placementState, caller.id);
  if (!sessionBoard) return joinOrCreateForNew(placementState, caller, title);
  const loading = await placementState.boardStore.loadedRecordOf(sessionBoard.board.id);
  const isSessionBoardDamaged = !loading.ok && loading.reply.body.ok === false && loading.reply.body.error === DAMAGED_BOARD_TEXT;
  if (isSessionBoardDamaged) return joinOrCreateForNew(placementState, caller, title);
  return refusal(409, whyNoNewBoardFor(placementState, caller, sessionBoard));
}

async function showBoardIdFor(placementState: PlacementState, caller: WhiteboardCaller, newBoardTitle: string): Promise<{ ok: true; boardId: string; provisionalTitle: string | null } | { ok: false; reply: WhiteboardReply }> {
  const sessionBoard = sessionBoardOf(placementState, caller.id);
  const isCallerOnSessionBoard = sessionBoard !== null && caller.id in sessionBoard.cursorBySessionId;
  const connected = sessionBoard && !isCallerOnSessionBoard ? await placementState.ops.connectBoard(sessionBoard.board.id, caller.id, caller.project, { isAutoJoin: true }) : null;
  if (connected && connected.status !== 200) return { ok: false, reply: connected };
  if (sessionBoard) return { ok: true, boardId: sessionBoard.board.id, provisionalTitle: null };
  const provisionalTitle = newBoardTitle.slice(0, WHITEBOARD_LIMITS.title);
  const { reply, isCreated } = await joinOrCreateBoardFor(placementState, caller, provisionalTitle);
  if (!reply.body.ok || !('board' in reply.body)) return { ok: false, reply };
  return { ok: true, boardId: reply.body.board.id, provisionalTitle: isCreated ? provisionalTitle : null };
}

async function retitleProvisionalBoard(placementState: PlacementState, boardId: string, provisionalTitle: string, title: string, namedForSessionId: string): Promise<boolean> {
  await placementState.context.whenLoaded();
  if (!placementState.context.recordsByBoardId.has(boardId)) return false;
  const reply = await placementState.boardStore.changeRecord(boardId, async (record) => {
    if (record.board.title !== provisionalTitle) return { ok: false, reply: refusal(409, 'the board was renamed since it was created') };
    const applied = await placementState.ops.applyOpsToRecord(record, [{ op: 'board', title }], GLIMMERVOID_AUTHOR, { sessionActedForOf: () => namedForSessionId });
    if (!applied.ok) return { ok: false, reply: refusal(400, applied.error) };
    return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged };
  });
  return reply.status === 200;
}

async function worktreeRelativePathOf(root: string, sourcePath: string): Promise<string | null> {
  const [realRoot, realSource] = await Promise.all([fsp.realpath(root).catch(() => null), fsp.realpath(sourcePath).catch(() => null)]);
  const linkPath = realRoot && realSource ? path.relative(realRoot, realSource) : '';
  if (!linkPath || linkPath.startsWith('..') || path.isAbsolute(linkPath)) return null;
  return linkPath.split(path.sep).join('/');
}

async function linkFor(placementState: PlacementState, boardId: string, sourcePath: string, callerId: string): Promise<{ ok: true; link: { path: string; sessionId: string | null } } | { ok: false; reply: WhiteboardReply }> {
  const board = placementState.context.recordsByBoardId.get(boardId)?.board;
  const boardRoot = board ? placementState.hooks.linkRootOf(board) : null;
  const pathInBoardWorktree = boardRoot === null ? null : await worktreeRelativePathOf(boardRoot, sourcePath);
  if (pathInBoardWorktree !== null) return { ok: true, link: { path: pathInBoardWorktree, sessionId: null } };
  const callerRoot = board?.codeSessionId === callerId ? null : placementState.context.codeContextOf(callerId)?.root ?? null;
  const pathInCallerWorktree = callerRoot === null ? null : await worktreeRelativePathOf(callerRoot, sourcePath);
  if (pathInCallerWorktree !== null) return { ok: true, link: { path: pathInCallerWorktree, sessionId: callerId } };
  if (boardRoot === null && callerRoot === null) return { ok: false, reply: refusal(409, 'show links a file inside the board code session worktree or this session worktree, and neither is running; set one with {"op":"board","codeSessionId":"<session id>"} or show without link') };
  const worktrees = [boardRoot, callerRoot].filter((root) => root !== null).join(' or ');
  return { ok: false, reply: refusal(409, `show links a file inside ${worktrees}, and ${sourcePath} is not in it, so nothing was shown`) };
}

function nearRefusalFor(placementState: PlacementState, caller: WhiteboardCaller, near: Near | null): WhiteboardReply | null {
  if (near === null) return null;
  const sessionBoard = sessionBoardOf(placementState, caller.id);
  if (!sessionBoard) return refusal(409, `show places a card near ${near.of} only on a board this session is connected to, and it has none yet, so nothing was shown; show without near first, or connect to the board that holds ${near.of}`);
  return sessionBoard.board.elements.get(near.of)?.kind === 'box' ? null : refusal(400, `${near.of} is not a box on board "${sessionBoard.board.title}", so nothing was shown`);
}

async function shownPlacementOf(placementState: PlacementState, record: BoardRecord, card: ShownCard, authorId: string, layout: LayoutSummary) {
  const { bounds: contentBounds, pinnedOffsetY } = layout.chrome;
  const lastOperatorView = placementState.context.tiles.operatorViewOf(record.board.id)?.view ?? null;
  const drawnInView = lastOperatorView ? await drawnRectsIn(placementState.context, record.board, lastOperatorView, pinnedOffsetY) : null;
  const shownCardNear = card.near === null ? await ownCardNear(placementState.context, record.board, authorId, pinnedOffsetY) : null;
  await rememberRootOf(placementState, authorId);
  const isInOwnArea = card.near === null && isSharedWithOtherSessions(placementState, record, authorId);
  const writtenBoxId = isInOwnArea && !shownCardNear ? newestWrittenBoxIdOf(placementState.context, record.board, authorId) : null;
  const anchorCard = writtenBoxId ? await boxNear(placementState.context, record.board, writtenBoxId, pinnedOffsetY) : shownCardNear;
  const ownAreaOrigin = isInOwnArea ? await areaOriginFor(placementState, record.board, authorId, layout.chrome) : null;
  const ownCard = anchorCard && isInOwnArea ? { ...anchorCard, boxesNear: [...anchorCard.boxesNear, ...otherAreaRectsOf(placementState, record.board.id, authorId)] } : anchorCard;
  return { contentBounds, pinnedOffsetY, operatorView: drawnInView ? lastOperatorView : null, boxesInView: drawnInView ?? [], ownCard, ownAreaOrigin, isFamily: isFamilyOf(placementState, authorId) };
}

function placeShownCard(placementState: PlacementState, boardId: string, card: ShownCard, author: Author, unloaded: readonly UnloadedReference[]): Promise<WhiteboardReply> {
  return placementState.boardStore.changeRecord(boardId, async (record) => {
    const layout = await placementState.context.tiles.summaryOf(record.board).catch((error: unknown) => {
      placementState.context.logger.warn(`[whiteboard] board ${record.board.id} could not be laid out to place a shown file: ${errorMessage(error)}`);
      return null;
    });
    if (!layout) return { ok: false, reply: refusal(503, 'the board layout could not be read, so nothing was shown; try again') };
    const shownBox = shownBoxOp(record.board, await shownPlacementOf(placementState, record, card, author.id, layout), card, author);
    if (!shownBox.ok) return { ok: false, reply: refusal(400, `${shownBox.error}, so nothing changed`) };
    const { op, frameOp, boxId, isUpdate } = shownBox;
    const framed = frameOp ? await placementState.ops.applyOpsToRecord(record, [op, frameOp], author) : null;
    const applied = framed?.ok === true && !unreadChangeRefusalOf(record, author.id, framed.staged.afterById) ? framed : await placementState.ops.applyOpsToRecord(record, [op], author);
    if (!applied.ok) return { ok: false, reply: refusal(400, `${applied.error}, so nothing changed`) };
    const unreadRefusal = isUpdate ? shownCardUpdateRefusalOf(record, author.id, boxId) : unreadChangeRefusalOf(record, author.id, applied.staged.afterById);
    if (unreadRefusal) return { ok: false, reply: refusal(409, `${unreadRefusal}, so nothing changed`) };
    const { board } = applied.record;
    const linkNote = card.media.link ? `, linked to ${card.media.link.path}: the card follows every change to that file live, and an operator save writes it` : '';
    const note = withUnloadedNote(`${isUpdate ? 'updated' : 'showed'} ${card.title} ${isUpdate ? 'in place in' : 'as'} box ${boxId} on board "${board.title}" (${board.id})${linkNote}, where the operator sees it; show the same file again to update this card, or change it with whiteboard put`, unloaded);
    const reply = placementState.hooks.withBoardLink({ status: 200, body: { ok: true, board: placementState.boardStore.summaryOf(applied.record, placementState.context.now()), note } }, board.id, [boxId]);
    return { ok: true, record: applied.record, reply, patch: applied.patch, staged: applied.staged };
  });
}

async function withProseMarkdownNote(reply: WhiteboardReply, sourcePath: string, mime: string): Promise<WhiteboardReply> {
  if (reply.status !== 200 || !('note' in reply.body) || mime !== 'text/markdown') return reply;
  if (!await isAllProseMarkdown(sourcePath)) return reply;
  return { ...reply, body: { ...reply.body, note: `${reply.body.note} ${ALL_PROSE_MARKDOWN_NOTE}` } };
}

async function resolveShowMedia(placementState: PlacementState, boardId: string, sourcePath: string, callerId: string, media: BoxMedia): Promise<{ ok: true; media: BoxMedia } | { ok: false; reply: WhiteboardReply }> {
  const linked = await linkFor(placementState, boardId, sourcePath, callerId);
  if (!linked.ok) return linked;
  return { ok: true, media: { ...media, link: { ...linked.link, syncedHash: media.asset } } };
}

async function showOnBoard(placementState: PlacementState, caller: WhiteboardCaller, requestedPath: string, { caption, isLinked, near }: ShowOptions): Promise<WhiteboardReply> {
  const nearRefusal = nearRefusalFor(placementState, caller, near);
  if (nearRefusal) return nearRefusal;
  const sourcePath = path.resolve(caller.cwd ?? placementState.context.boardsRoot, requestedPath);
  const ingested = await placementState.context.assets.ingestFile(sourcePath, caller.id);
  if (!ingested.ok) return refusal(ingested.status, ingested.error);
  if (isLinked && !isLinkableMediaKind(ingested.media.kind)) return refusal(400, `show links only a Markdown or Fountain doc, a CSV, TSV or XLSX sheet or an HTML page, and ${requestedPath} is a ${ingested.media.kind}, so nothing was shown`);
  const pageTitle = ingested.media.kind === 'page' ? await pageTitleOf(sourcePath) : null;
  const fileName = path.basename(sourcePath);
  const target = await showBoardIdFor(placementState, caller, pageTitle ?? (path.parse(fileName).name || fileName));
  if (!target.ok) return target.reply;
  const resolvedMedia = isLinked ? await resolveShowMedia(placementState, target.boardId, sourcePath, caller.id, ingested.media) : { ok: true as const, media: ingested.media };
  if (!resolvedMedia.ok) return resolvedMedia.reply;
  const card: ShownCard = { media: resolvedMedia.media, title: pageTitle ?? fileName, caption, near };
  const reply = await placeShownCard(placementState, target.boardId, card, { id: caller.id, name: caller.name }, ingested.unloaded);
  if (reply.status === 200 && target.provisionalTitle !== null) {
    placementState.context.onBoardNamedProvisionally({ boardId: target.boardId, provisionalTitle: target.provisionalTitle, sessionId: caller.id, cardTitle: card.title, caption });
  }
  return withProseMarkdownNote(reply, sourcePath, resolvedMedia.media.mime);
}

async function boxRectsOf(placementState: PlacementState, boardId: string, boxIds: readonly string[]): Promise<Record<string, Rect>> {
  const board = boxIds.length === 0 ? null : await placementState.boardStore.loadedBoardOf(boardId);
  if (!board) return {};
  const pins = await placementState.context.tiles.pinPositionsOf(board, [...new Set(boxIds)]);
  return Object.fromEntries(boxIds.flatMap((boxId) => {
    const laidOut = pins.laidOutBoxOf(boxId);
    return laidOut ? [[boxId, { x: laidOut.x, y: laidOut.y, width: laidOut.width, height: laidOut.height }]] : [];
  }));
}

function createWhiteboardPlacement(context: WhiteboardWiringContext, boardStore: WhiteboardBoardStore, ops: WhiteboardOps, hooks: PlacementHooks) {
  const areaLeftByRootSessionIdByBoardId = new Map<string, Map<string, number>>();
  const rootIdBySessionId = new Map<string, string>();
  const placementState: PlacementState = {
    context, boardStore, ops, hooks, announcedVersionByBoardIdBySessionId: new Map(), areaLeftByRootSessionIdByBoardId, rootIdBySessionId,
    sessionAreaStore: createJsonStateStore({
      name: 'board session areas', filePath: path.join(context.boardsRoot, SESSION_AREAS_FILENAME), parse: parseSessionAreas,
      adopt: (loadedAreas) => {
        for (const [boardId, areaLefts] of Object.entries(loadedAreas?.areaLeftByRootSessionIdByBoardId ?? {})) areaLeftByRootSessionIdByBoardId.set(boardId, new Map(Object.entries(areaLefts)));
        for (const [sessionId, rootId] of Object.entries(loadedAreas?.rootIdBySessionId ?? {})) rootIdBySessionId.set(sessionId, rootId);
      },
      warn: (message, fields) => context.logger.warn(`[whiteboard] ${message} ${JSON.stringify(fields)}`),
    }),
    sessionAreaWriteQueue: createSerialQueue(),
  };
  return {
    loadSessionAreas: () => placementState.sessionAreaStore.load(),
    forgetBoardArea: (boardId: string) => { placementState.areaLeftByRootSessionIdByBoardId.delete(boardId); },
    forgetAnnouncementsFor: (isClosedSession: (sessionId: string) => boolean) => {
      for (const sessionId of [...placementState.announcedVersionByBoardIdBySessionId.keys()].filter(isClosedSession)) placementState.announcedVersionByBoardIdBySessionId.delete(sessionId);
    },
    isFamilyOf: (sessionId: string) => isFamilyOf(placementState, sessionId),
    layoutChecksOf: (sessionId: string) => layoutChecksOf(placementState, sessionId),
    layoutFreshnessOf: (sessionId: string) => layoutFreshnessOf(context, sessionId),
    takeBoardNotice: (sessionId: string) => takeBoardNotice(placementState, sessionId),
    attachMedia: (caller: WhiteboardCaller, requestedPath: string) => attachMedia(context, caller, requestedPath),
    showOnBoard: (caller: WhiteboardCaller, requestedPath: string, options: ShowOptions) => showOnBoard(placementState, caller, requestedPath, options),
    retitleProvisionalBoard: (boardId: string, provisionalTitle: string, title: string, namedForSessionId: string) => retitleProvisionalBoard(placementState, boardId, provisionalTitle, title, namedForSessionId),
    createUnlessOnBoard: (caller: WhiteboardCaller, title: string) => createUnlessOnBoard(placementState, caller, title),
    boxRectsOf: (boardId: string, boxIds: readonly string[]) => boxRectsOf(placementState, boardId, boxIds),
  };
}

export { createWhiteboardPlacement };
