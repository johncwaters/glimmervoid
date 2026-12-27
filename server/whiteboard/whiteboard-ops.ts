import fsp from 'node:fs/promises';
import path from 'node:path';

import { BoardAttachments, WHITEBOARD_LIMITS } from '../../shared/contracts/whiteboard.ts';
import type { Board, BoardRecord, BoardReview, BoxMedia, Element, Op, OperatorOp } from '../../shared/contracts/whiteboard.ts';
import type { WhiteboardPatch } from '../../shared/contracts/control/whiteboard-messages.ts';
import { stageOps, unplacedNearTargetIdsOf } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { Author, PinPositions } from '../../shared/contracts/whiteboard-ops-core.ts';
import { assetIdOf, boardIndexOf } from '../../shared/whiteboard-board-index.ts';
import type { LayoutSummary } from './board-tile-service.ts';
import { referencedRefs, reviewBoard } from '../../shared/whiteboard-anchor-core.ts';
import { cappedWarnings } from '../../shared/whiteboard-route-core.ts';
import { readAnchorFileFacts, readChangeFacts } from './whiteboard-anchor-facts.ts';
import { stepBoxesOf } from '../../shared/whiteboard-plan-core.ts';
import {
  agentPutRefusalOf, connectSession, disconnectSession, habitWarningsOf, isSameProject, recordPut, unreadChangeRefusalOf,
} from '../core/whiteboard-store-core.ts';
import { createJsonStateStore } from '../json-file.ts';
import { createSerialQueue } from '../spawn-gate.ts';
import { errorMessage } from '../../shared/text.ts';
import { isLinkableMediaKind, linkPathProblem, withServerSyncedHash } from '../../shared/contracts/whiteboard-link-core.ts';
import {
  DELETED_BOARD_TEXT, GLIMMERVOID_AUTHOR, PUT_GUIDE,
  changeActedFor, elementIdsNamedBy, isProjectFolderPresent, mediaOfBoxIn, noPutRefusal, noSessionActedFor, refusal,
} from './whiteboard-wiring-context.ts';
import type {
  AppliedOps, CommittedReply, PutRefusalCheck, SessionActedForOf, WhiteboardCaller, WhiteboardReply, WhiteboardWiringContext,
} from './whiteboard-wiring-context.ts';
import type { WhiteboardBoardStore } from './whiteboard-board-store.ts';

const ATTACHMENTS_FILENAME = 'session-attachments.state';
const RELEASE_HOLD_MS = 60 * 60_000;
const UNREADABLE_LAYOUT_WARNING = 'the board could not be laid out after this put, so its layout warnings are unknown and the dashboard may not show it';

interface WhiteboardOpsHooks {
  isFamilyOf(sessionId: string): (otherId: string) => boolean;
  boardSharingLinkedFolderOf(before: Board, after: Board): Board | null;
}

interface WhiteboardOpsState {
  context: WhiteboardWiringContext;
  boardStore: WhiteboardBoardStore;
  hooks: WhiteboardOpsHooks;
  attachedBoardIdBySessionId: Map<string, string>;
  latestAttachmentTicketBySessionId: Map<string, number>;
  attachmentTicketCount: number;
  attachmentStore: ReturnType<typeof createJsonStateStore<Record<string, string>>>;
  attachmentWriteQueue: ReturnType<typeof createSerialQueue>;
}

function linkRefusalOf(boxId: string, media: BoxMedia, mediaBefore: BoxMedia | null): string | null {
  if (media.link === null) return null;
  if (!isLinkableMediaKind(media.kind)) return `box ${boxId} links its ${media.kind} to a file, but only a Markdown or Fountain doc, a CSV, TSV or XLSX sheet or an HTML page can be linked`;
  if (media.link.path === mediaBefore?.link?.path) return null;
  const pathProblem = linkPathProblem(media.link.path);
  return pathProblem ? `box ${boxId}: ${pathProblem}` : null;
}

function stagedRefusalOf(context: WhiteboardWiringContext, boardBefore: Board, afterById: ReadonlyMap<string, Element | null>): string | null {
  for (const element of afterById.values()) {
    const before = element ? boardBefore.elements.get(element.id) : undefined;
    if (element?.kind !== 'box' || !element.media) continue;
    const mediaBefore = before?.kind === 'box' ? before.media : null;
    if (JSON.stringify(mediaBefore) === JSON.stringify(element.media)) continue;
    const linkRefusal = linkRefusalOf(element.id, element.media, mediaBefore);
    if (linkRefusal) return linkRefusal;
    const mismatch = context.assets.mismatchOf(element.media);
    if (mismatch) return `box ${element.id} names ${mismatch}`;
  }
  return null;
}

function holdReleasedAssets(context: WhiteboardWiringContext, board: Board, releasedAssetIds: ReadonlySet<string>): void {
  const assetRefCount = boardIndexOf(board.elements).assetRefCount;
  for (const releasedAssetId of releasedAssetIds) {
    if (!assetRefCount.has(releasedAssetId)) context.assets.hold(releasedAssetId, RELEASE_HOLD_MS);
  }
}

async function basePinPositionsFor(context: WhiteboardWiringContext, board: Board, ops: readonly OperatorOp[]): Promise<{ ok: true; pins: PinPositions | null } | { ok: false; error: string }> {
  const nearTargetIds = unplacedNearTargetIdsOf(board, ops);
  if (nearTargetIds.length === 0) return { ok: true, pins: null };
  try {
    return { ok: true, pins: await context.tiles.pinPositionsOf(board, nearTargetIds) };
  } catch (error: unknown) {
    context.logger.warn(`[whiteboard] board ${board.id} could not be laid out to place boxes near ${nearTargetIds.join(', ')}: ${errorMessage(error)}`);
    return { ok: false, error: `the whiteboard layout could not place boxes near ${nearTargetIds.join(', ')} right now, so send the put again` };
  }
}

async function refRootOf(context: WhiteboardWiringContext, board: Board): Promise<string | null> {
  const codeContext = board.codeSessionId ? context.codeContextOf(board.codeSessionId) : null;
  if (codeContext) return codeContext.root;
  if (board.project === null || !(await isProjectFolderPresent(board.project))) return null;
  return board.project;
}

async function reviewFor(context: WhiteboardWiringContext, board: Board, { readsChanges, elementIds = null }: { readsChanges: boolean; elementIds?: ReadonlySet<string> | null }): Promise<BoardReview> {
  const codeContext = board.codeSessionId ? context.codeContextOf(board.codeSessionId) : null;
  const refRoot = await refRootOf(context, board);
  if (refRoot === null) return reviewBoard(board, null, elementIds);
  const anchorFileFacts = await readAnchorFileFacts(refRoot, referencedRefs(board, elementIds));
  if (!codeContext) return reviewBoard(board, { ...anchorFileFacts, changes: null }, elementIds);
  const changes = readsChanges ? await readChangeFacts(codeContext.readChangeScopes) : null;
  return reviewBoard(board, { ...anchorFileFacts, changes }, elementIds);
}

async function withRefHashesStamped(context: WhiteboardWiringContext, board: Board, ops: readonly OperatorOp[], confirmsRefs: boolean): Promise<OperatorOp[]> {
  const addedBoxIds = new Set<string>();
  const stampedRefsByOpIndex = new Map<number, string[]>();
  ops.forEach((op, opIndex) => {
    if (op.op === 'add' && op.element.kind === 'box') {
      addedBoxIds.add(op.element.id);
      stampedRefsByOpIndex.set(opIndex, op.element.refs);
    }
    const isBoxSet = op.op === 'set' && (board.elements.get(op.id)?.kind === 'box' || addedBoxIds.has(op.id));
    if (isBoxSet && confirmsRefs && Array.isArray(op.fields.refs)) stampedRefsByOpIndex.set(opIndex, op.fields.refs.filter((ref) => typeof ref === 'string'));
  });
  const stampedRefs = [...new Set([...stampedRefsByOpIndex.values()].flat())];
  const refRoot = stampedRefs.length > 0 ? await refRootOf(context, board) : null;
  const hashByRef = refRoot === null ? new Map<string, string | null>() : (await readAnchorFileFacts(refRoot, stampedRefs)).hashByRef;
  const hashesOf = (refs: readonly string[]): Record<string, string> => Object.fromEntries(refs.flatMap((ref) => {
    const hash = hashByRef.get(ref);
    return hash ? [[ref, hash]] : [];
  }));
  return ops.map((op, opIndex): OperatorOp => {
    const stampedRefsOfOp = stampedRefsByOpIndex.get(opIndex);
    if (op.op === 'add' && op.element.kind === 'box') return { ...op, element: { ...op.element, refHashes: hashesOf(stampedRefsOfOp ?? []) } };
    if (op.op !== 'set') return op;
    const { refHashes: _ignoredRefHashes, ...fields } = op.fields;
    return stampedRefsOfOp ? { ...op, fields: { ...fields, refHashes: hashesOf(stampedRefsOfOp) } } : { ...op, fields };
  });
}

async function applyOpsToRecord(
  context: WhiteboardWiringContext,
  record: BoardRecord,
  unstampedOps: readonly OperatorOp[],
  author: Author,
  { confirmsRefs = false, isAuthoring = author.id !== GLIMMERVOID_AUTHOR.id, sessionActedForOf = noSessionActedFor }: { confirmsRefs?: boolean; isAuthoring?: boolean; sessionActedForOf?: SessionActedForOf } = {},
): Promise<AppliedOps> {
  const ops = await withRefHashesStamped(context, record.board, unstampedOps, confirmsRefs);
  const pinned = await basePinPositionsFor(context, record.board, ops);
  if (!pinned.ok) return pinned;
  const stagedOutcome = stageOps(record.board, ops, author, context.now(), pinned.pins);
  if (!stagedOutcome.ok) return stagedOutcome;
  const refusalText = stagedRefusalOf(context, record.board, stagedOutcome.afterById);
  if (refusalText) return { ok: false, error: refusalText };
  const releasedAssetIds = new Set([...stagedOutcome.afterById.keys()].flatMap((id) => assetIdOf(record.board.elements.get(id)) ?? []));
  const next = recordPut(record, { ...stagedOutcome, changes: stagedOutcome.changes.map((change) => changeActedFor(change, sessionActedForOf(change.elementId))) });
  const patch: WhiteboardPatch = {
    boardId: record.board.id, fromVersion: record.board.version, toVersion: next.board.version,
    author: { id: author.id, name: author.name }, updatedAt: next.board.updatedAt, diff: stagedOutcome.diff, before: stagedOutcome.before, places: stagedOutcome.places,
  };
  const commit = (): void => {
    stagedOutcome.commit();
    holdReleasedAssets(context, record.board, releasedAssetIds);
  };
  return { ok: true, record: next, patch, staged: { diff: stagedOutcome.diff, afterById: stagedOutcome.afterById, reslottedFollowers: stagedOutcome.reslottedFollowers, restoreWarnings: stagedOutcome.warnings, writtenBy: isAuthoring ? author.id : null, writerOf: (elementId) => context.writerByElementIdByBoardId.get(record.board.id)?.get(elementId) ?? null, commit } };
}

function applyPut(opsState: WhiteboardOpsState, boardId: string, opsOf: (board: Board) => readonly OperatorOp[], author: Author, { confirmsRefs = true, isAuthoring, refusalOf = noPutRefusal }: { confirmsRefs?: boolean; isAuthoring?: boolean; refusalOf?: PutRefusalCheck } = {}): Promise<WhiteboardReply> {
  return opsState.boardStore.changeRecord(boardId, async (record) => {
    const ops = opsOf(record.board);
    const linkProblem = ops.flatMap((op) => (op.op === 'board' && typeof op.link === 'string' ? [linkPathProblem(op.link)] : [])).find((problemText) => problemText !== null);
    if (linkProblem) return { ok: false, reply: refusal(400, `${linkProblem}, so nothing changed`) };
    if (ops.length === 0) return { ok: true, record, reply: { status: 200, body: { ok: true, version: record.board.version } } };
    const linkOf = (boxId: string) => mediaOfBoxIn(record.board, boxId)?.link ?? null;
    const applied = await applyOpsToRecord(opsState.context, record, ops.map((op) => (op.op === 'restore' ? op : withServerSyncedHash(op, linkOf))), author, { confirmsRefs, ...(isAuthoring === undefined ? {} : { isAuthoring }) });
    if (!applied.ok) return { ok: false, reply: refusal(400, `${applied.error}, so nothing changed`) };
    const putRefusal = refusalOf(record, applied.staged.afterById);
    if (putRefusal) return { ok: false, reply: refusal(409, `${putRefusal}, so nothing changed`) };
    const boardSharingFolder = opsState.hooks.boardSharingLinkedFolderOf(record.board, applied.record.board);
    if (boardSharingFolder) return { ok: false, reply: refusal(409, `the board ${boardSharingFolder.title} already links ${applied.record.board.link}, and two boards on one folder would write over each other, so nothing changed`) };
    const replyAfterCommit = (saved: BoardRecord, layout: LayoutSummary | null): CommittedReply => {
      const warnings = layout?.warnings ?? [UNREADABLE_LAYOUT_WARNING];
      const body = { ok: true as const, version: saved.board.version, ...(warnings.length > 0 ? { warnings } : {}) };
      return { reply: { status: 200, body, ...(applied.staged.restoreWarnings.length > 0 ? { restoreWarnings: applied.staged.restoreWarnings } : {}) } };
    };
    return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged, replyAfterCommit };
  });
}

function putOps(opsState: WhiteboardOpsState, boardId: string, ops: readonly OperatorOp[], author: Author, refusalOf: PutRefusalCheck = noPutRefusal): Promise<WhiteboardReply> {
  if (Buffer.byteLength(JSON.stringify(ops)) > WHITEBOARD_LIMITS.putBytes) {
    return Promise.resolve(refusal(413, `one put carries at most ${WHITEBOARD_LIMITS.putBytes} bytes of ops, so nothing changed`));
  }
  return applyPut(opsState, boardId, () => ops, author, { refusalOf });
}

async function reviewedPut(opsState: WhiteboardOpsState, boardId: string, ops: readonly Op[], author: Author, { isAgentWritten }: { isAgentWritten: boolean }): Promise<WhiteboardReply> {
  const agentRefusalOf: PutRefusalCheck = (recordBefore, afterById) => unreadChangeRefusalOf(recordBefore, author.id, afterById) ?? agentPutRefusalOf(recordBefore.board, afterById, opsState.hooks.isFamilyOf(author.id));
  const reply = await putOps(opsState, boardId, ops, author, isAgentWritten ? agentRefusalOf : noPutRefusal);
  const board = opsState.context.recordsByBoardId.get(boardId)?.board;
  if (!reply.body.ok || !('version' in reply.body) || 'elements' in reply.body || !board) return reply;
  const habitWarnings = habitWarningsOf(board, ops);
  const isCodeSessionChanged = ops.some((op) => op.op === 'board' && op.codeSessionId !== undefined);
  const elementIds = isCodeSessionChanged ? null : new Set(ops.flatMap(elementIdsNamedBy));
  const { anchorWarnings, stepWarnings } = await reviewFor(opsState.context, board, { readsChanges: stepBoxesOf(board).length > 0, elementIds });
  if (anchorWarnings.length === 0 && stepWarnings.length === 0 && habitWarnings.length === 0) return reply;
  return { status: reply.status, body: { ...reply.body, warnings: cappedWarnings([...reply.body.warnings ?? [], ...anchorWarnings, ...stepWarnings, ...habitWarnings]) } };
}

function connectionReply(opsState: WhiteboardOpsState, record: BoardRecord, note: string): WhiteboardReply {
  return { status: 200, body: { ok: true, board: opsState.boardStore.summaryOf(record, opsState.context.now()), note } };
}

function hasCardLinkedToCodeSession(board: Board): boolean {
  return [...board.elements.values()].some((element) => element.kind === 'box' && element.media?.link?.sessionId === null);
}

function connectBoard(opsState: WhiteboardOpsState, boardId: string, sessionId: string, project: string | null, { isAutoJoin = false, alsoConnectedSessionIds = [] }: { isAutoJoin?: boolean; alsoConnectedSessionIds?: readonly string[] } = {}): Promise<WhiteboardReply> {
  return opsState.boardStore.changeRecord(boardId, async (record) => {
    const connectedWith = (current: BoardRecord) => [...alsoConnectedSessionIds, sessionId].reduce(connectSession, current);
    const isCodeSessionGone = record.board.codeSessionId === null || opsState.context.codeContextOf(record.board.codeSessionId) === null;
    const isOfBoardProject = record.board.project === null || isSameProject(record.board.project, project);
    const canClaim = !isAutoJoin || !hasCardLinkedToCodeSession(record.board);
    const claimed = isCodeSessionGone && isOfBoardProject && canClaim ? await applyOpsToRecord(opsState.context, record, [{ op: 'board', codeSessionId: sessionId }], GLIMMERVOID_AUTHOR, { sessionActedForOf: () => sessionId }) : null;
    if (!claimed?.ok) {
      const next = connectedWith(record);
      return { ok: true, record: next, reply: connectionReply(opsState, next, PUT_GUIDE) };
    }
    const next = connectedWith(claimed.record);
    return { ok: true, record: next, reply: connectionReply(opsState, next, PUT_GUIDE), patch: claimed.patch, staged: claimed.staged };
  });
}

function takeAttachmentTicket(opsState: WhiteboardOpsState, sessionId: string): number {
  opsState.attachmentTicketCount += 1;
  opsState.latestAttachmentTicketBySessionId.set(sessionId, opsState.attachmentTicketCount);
  return opsState.attachmentTicketCount;
}

function sharedMarkPathOf(boardsRoot: string, boardId: string): string {
  return path.join(boardsRoot, `${boardId}.shared`);
}

function sharedStateOf(boardsRoot: string, boardId: string): Promise<'shared' | 'unshared' | 'unreadable'> {
  return fsp.access(sharedMarkPathOf(boardsRoot, boardId)).then(() => 'shared', (error: unknown) => (Reflect.get(Object(error), 'code') === 'ENOENT' ? 'unshared' : 'unreadable'));
}

function markShared(boardsRoot: string, boardId: string): Promise<boolean> {
  return fsp.writeFile(sharedMarkPathOf(boardsRoot, boardId), '').then(() => true, () => false);
}

async function unmarkShared(context: WhiteboardWiringContext, boardId: string): Promise<void> {
  await fsp.rm(sharedMarkPathOf(context.boardsRoot, boardId), { force: true }).catch((error: unknown) => context.logger.warn(`[whiteboard] the shared mark of board ${boardId} could not be removed: ${errorMessage(error)}`));
}

function persistAttachments(opsState: WhiteboardOpsState): Promise<boolean> {
  return opsState.attachmentWriteQueue.run(() => {
    const attachments = Object.fromEntries(opsState.attachedBoardIdBySessionId);
    return opsState.attachmentStore.write(attachments, () => `${JSON.stringify(attachments, null, 2)}\n`);
  });
}

function clearAttachment(opsState: WhiteboardOpsState, boardId: string, sessionId: string): Promise<boolean> {
  if (opsState.attachedBoardIdBySessionId.get(sessionId) === boardId) opsState.attachedBoardIdBySessionId.delete(sessionId);
  return persistAttachments(opsState);
}

async function releaseAttachmentsTo(opsState: WhiteboardOpsState, boardIds: ReadonlySet<string>): Promise<void> {
  await opsState.attachmentStore.load();
  const releasedSessionIds = [...opsState.attachedBoardIdBySessionId].filter(([, boardId]) => boardIds.has(boardId)).map(([sessionId]) => sessionId);
  if (releasedSessionIds.length === 0) return;
  for (const sessionId of releasedSessionIds) opsState.attachedBoardIdBySessionId.delete(sessionId);
  await persistAttachments(opsState);
}

async function attachBoard(opsState: WhiteboardOpsState, boardId: string, sessionId: string): Promise<WhiteboardReply> {
  await opsState.attachmentStore.load();
  const ticket = takeAttachmentTicket(opsState, sessionId);
  const project = opsState.context.projectOf(sessionId);
  await opsState.boardStore.fileInProjectQueue(boardId, () => project);
  const reply = await connectBoard(opsState, boardId, sessionId, project);
  const isStillConnected = sessionId in (opsState.context.recordsByBoardId.get(boardId)?.cursorBySessionId ?? {});
  const isLatestAttachmentAction = opsState.latestAttachmentTicketBySessionId.get(sessionId) === ticket;
  if (reply.status !== 200 || !isStillConnected || !isLatestAttachmentAction) return reply;
  opsState.attachedBoardIdBySessionId.set(sessionId, boardId);
  if (!(await persistAttachments(opsState))) return refusal(500, 'the board is beside this session, but saving that failed, so it is no longer beside it after a restart; try again');
  return reply;
}

async function detachBoard(opsState: WhiteboardOpsState, boardId: string, sessionId: string): Promise<WhiteboardReply> {
  await opsState.attachmentStore.load();
  takeAttachmentTicket(opsState, sessionId);
  if (!(await clearAttachment(opsState, boardId, sessionId))) return refusal(500, 'the board is no longer beside this session, but saving that failed, so it comes back after a restart; try again');
  const record = opsState.context.recordsByBoardId.get(boardId);
  if (!record) return refusal(404, DELETED_BOARD_TEXT);
  return connectionReply(opsState, record, 'the board is no longer beside this session');
}

function attachedRecordOf(opsState: WhiteboardOpsState, sessionId: string): BoardRecord | null {
  const attachedBoardId = opsState.attachedBoardIdBySessionId.get(sessionId);
  const record = attachedBoardId === undefined ? undefined : opsState.context.recordsByBoardId.get(attachedBoardId);
  if (!record || !(sessionId in record.cursorBySessionId)) return null;
  return record;
}

async function disconnectBoard(opsState: WhiteboardOpsState, boardId: string, sessionId: string): Promise<WhiteboardReply> {
  await opsState.attachmentStore.load();
  takeAttachmentTicket(opsState, sessionId);
  const reply = await opsState.boardStore.changeRecord(boardId, async (record) => {
    const next = disconnectSession(record, sessionId);
    return { ok: true, record: next, reply: connectionReply(opsState, next, 'this session is no longer told when this board changes') };
  });
  if (reply.status !== 200) return reply;
  if (!(await clearAttachment(opsState, boardId, sessionId))) return refusal(500, 'this session is no longer told when this board changes, but saving that failed, so the board comes back beside it after a restart; try again');
  return reply;
}

async function deleteAgentBoard(opsState: WhiteboardOpsState, boardId: string, caller: WhiteboardCaller): Promise<WhiteboardReply> {
  const record = opsState.context.recordsByBoardId.get(boardId);
  const boardProject = record?.board.project ?? null;
  if (boardProject !== null && !isSameProject(boardProject, caller.project)) {
    return refusal(403, 'a session deletes only a board of no project or of its own project, so this board is still here; the operator can delete it from the dashboard');
  }
  const hasOtherConnectedSession = Object.keys(record?.cursorBySessionId ?? {}).some((sessionId) => sessionId !== caller.id);
  const shared = await sharedStateOf(opsState.context.boardsRoot, boardId);
  if (shared === 'unreadable') return refusal(503, 'whether other sessions share this board could not be read, so it is still here; try again');
  if (shared === 'shared' || hasOtherConnectedSession) return refusal(409, 'other sessions share this board, so it is still here; remove the boxes of this session instead, and the operator can delete the board from the dashboard');
  return opsState.boardStore.removeBoard(boardId);
}

async function forgetClosedSessions(opsState: WhiteboardOpsState, isClosedSession: (sessionId: string) => boolean): Promise<void> {
  await opsState.context.whenLoaded();
  const closedAttachedSessionIds = [...opsState.attachedBoardIdBySessionId.keys()].filter(isClosedSession);
  for (const sessionId of closedAttachedSessionIds) opsState.attachedBoardIdBySessionId.delete(sessionId);
  if (closedAttachedSessionIds.length > 0) await persistAttachments(opsState);
  for (const sessionId of [...opsState.latestAttachmentTicketBySessionId.keys()].filter(isClosedSession)) opsState.latestAttachmentTicketBySessionId.delete(sessionId);
  const closedConnectionsPerBoard = [...opsState.context.recordsByBoardId].map(([boardId, record]) => ({ boardId, closedSessionIds: Object.keys(record.cursorBySessionId).filter(isClosedSession) }));
  await Promise.all(closedConnectionsPerBoard
    .filter(({ closedSessionIds }) => closedSessionIds.length > 0)
    .map(({ boardId, closedSessionIds }) => opsState.boardStore.changeHead(boardId, (current) => closedSessionIds.reduce(disconnectSession, current))));
}

function createWhiteboardOps(context: WhiteboardWiringContext, boardStore: WhiteboardBoardStore, hooks: WhiteboardOpsHooks) {
  const attachedBoardIdBySessionId = new Map<string, string>();
  const opsState: WhiteboardOpsState = {
    context, boardStore, hooks, attachedBoardIdBySessionId, latestAttachmentTicketBySessionId: new Map(), attachmentTicketCount: 0,
    attachmentStore: createJsonStateStore({
      name: 'board attachments', filePath: path.join(context.boardsRoot, ATTACHMENTS_FILENAME),
      parse: (parsedInput) => BoardAttachments.safeParse(parsedInput).data ?? null,
      adopt: (loadedAttachments) => {
        for (const [sessionId, boardId] of Object.entries(loadedAttachments ?? {})) attachedBoardIdBySessionId.set(sessionId, boardId);
      },
      warn: (message, fields) => context.logger.warn(`[whiteboard] ${message} ${JSON.stringify(fields)}`),
    }),
    attachmentWriteQueue: createSerialQueue(),
  };
  return {
    loadAttachments: () => opsState.attachmentStore.load(),
    applyOpsToRecord: (record: BoardRecord, unstampedOps: readonly OperatorOp[], author: Author, options?: { confirmsRefs?: boolean; isAuthoring?: boolean; sessionActedForOf?: SessionActedForOf }) => applyOpsToRecord(context, record, unstampedOps, author, options),
    reviewFor: (board: Board, options: { readsChanges: boolean; elementIds?: ReadonlySet<string> | null }) => reviewFor(context, board, options),
    putOps: (boardId: string, ops: readonly OperatorOp[], author: Author, refusalOf?: PutRefusalCheck) => putOps(opsState, boardId, ops, author, refusalOf),
    reviewedPut: (boardId: string, ops: readonly Op[], author: Author, options: { isAgentWritten: boolean }) => reviewedPut(opsState, boardId, ops, author, options),
    connectBoard: (boardId: string, sessionId: string, project: string | null, options?: { isAutoJoin?: boolean; alsoConnectedSessionIds?: readonly string[] }) => connectBoard(opsState, boardId, sessionId, project, options),
    attachBoard: (boardId: string, sessionId: string) => attachBoard(opsState, boardId, sessionId),
    detachBoard: (boardId: string, sessionId: string) => detachBoard(opsState, boardId, sessionId),
    disconnectBoard: (boardId: string, sessionId: string) => disconnectBoard(opsState, boardId, sessionId),
    attachedRecordOf: (sessionId: string) => attachedRecordOf(opsState, sessionId),
    releaseAttachmentsTo: (boardIds: ReadonlySet<string>) => releaseAttachmentsTo(opsState, boardIds),
    deleteAgentBoard: (boardId: string, caller: WhiteboardCaller) => deleteAgentBoard(opsState, boardId, caller),
    sharedStateOf: (boardId: string) => sharedStateOf(context.boardsRoot, boardId),
    markShared: (boardId: string) => markShared(context.boardsRoot, boardId),
    unmarkShared: (boardId: string) => unmarkShared(context, boardId),
    forgetClosedSessions: (isClosedSession: (sessionId: string) => boolean) => forgetClosedSessions(opsState, isClosedSession),
  };
}

type WhiteboardOps = ReturnType<typeof createWhiteboardOps>;

export { createWhiteboardOps };
export type { WhiteboardOps };
