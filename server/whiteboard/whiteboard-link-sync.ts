import fsp from 'node:fs/promises';
import path from 'node:path';

import type { Board, BoxMedia, LinkStateOfBox, MediaLink } from '../../shared/contracts/whiteboard.ts';
import { OPERATOR_AUTHOR } from '../../shared/contracts/whiteboard-ops-core.ts';
import { boardIndexOf } from '../../shared/whiteboard-board-index.ts';
import { boardDiffOps } from '../core/board-file-core.ts';
import { type LinkRootOf, saveLinkedDoc, syncLinkedBoxes } from './linked-media.ts';
import { createLinkedBoards } from './linked-board.ts';
import type { LinkSync, WatchedFolder } from './linked-board.ts';
import { createWatchDebounce } from '../../detection/watch-debounce.ts';
import type { WatchDebounce } from '../../detection/watch-debounce.ts';
import { createCoalescedTimer } from '../../shared/coalesce-timer.ts';
import { errorMessage } from '../../shared/text.ts';
import {
  GLIMMERVOID_AUTHOR,
  linkSessionOf, mediaOfBoxIn, operatorReplyOf, refusal,
} from './whiteboard-wiring-context.ts';
import type { OperatorReply, WhiteboardReply, WhiteboardWiringContext } from './whiteboard-wiring-context.ts';
import type { WhiteboardBoardStore } from './whiteboard-board-store.ts';
import type { WhiteboardOps } from './whiteboard-ops.ts';

const LINK_AUTOSAVE_DELAY_MS = 1000;
const LINK_WATCH_DEBOUNCE_MS = 250;

type LinkedCardFollow = WatchedFolder & { watcher: WatchDebounce; boxIdsByBoardId: Map<string, Set<string>> };

interface LinkSyncState {
  context: WhiteboardWiringContext;
  boardStore: WhiteboardBoardStore;
  ops: WhiteboardOps;
  linkedBoards: ReturnType<typeof createLinkedBoards>;
  linkedFolderKeeperIdByKey: Map<string, string>;
  linkAutosaveByBoardId: Map<string, ReturnType<typeof createCoalescedTimer>>;
  linkWatchByBoardId: Map<string, WatchedFolder & { watcher: WatchDebounce }>;
  linkFollowingStop: AbortController;
  linkedCardFollowByFolder: Map<string, LinkedCardFollow>;
  linkedCardFollowQueueByBoardId: Map<string, Promise<void>>;
}

function linkRootOf(context: WhiteboardWiringContext, board: Board): string | null {
  return board.codeSessionId ? context.codeContextOf(board.codeSessionId)?.root ?? null : null;
}

function linkRootsOf(context: WhiteboardWiringContext, board: Board): LinkRootOf {
  const boardRoot = linkRootOf(context, board);
  return (link) => (link.sessionId === null ? boardRoot : context.codeContextOf(link.sessionId)?.root ?? null);
}

function linkedFolderKeyOf(context: WhiteboardWiringContext, board: Board): string | null {
  const root = linkRootOf(context, board);
  return root === null || board.link === null ? null : path.resolve(root, board.link).toLowerCase();
}

function boardSharingLinkedFolderOf(context: WhiteboardWiringContext, boardBefore: Board, boardAfter: Board): Board | null {
  const isLinkMoved = boardAfter.link !== boardBefore.link || boardAfter.codeSessionId !== boardBefore.codeSessionId;
  const folderKey = linkedFolderKeyOf(context, boardAfter);
  if (!isLinkMoved || folderKey === null) return null;
  const sharingRecord = [...context.recordsByBoardId.values()].find((other) => other.board.id !== boardAfter.id && linkedFolderKeyOf(context, other.board) === folderKey);
  return sharingRecord?.board ?? null;
}

function boardKeepingLinkedFolderOf(linkState: LinkSyncState, board: Board): Board | null {
  const folderKey = linkedFolderKeyOf(linkState.context, board);
  if (folderKey === null) return null;
  const keeperId = linkState.linkedFolderKeeperIdByKey.get(folderKey);
  const keeper = keeperId === undefined || keeperId === board.id ? undefined : linkState.context.recordsByBoardId.get(keeperId)?.board;
  if (keeper && linkedFolderKeyOf(linkState.context, keeper) === folderKey) return keeper;
  linkState.linkedFolderKeeperIdByKey.set(folderKey, board.id);
  return null;
}

function noteLinkState(linkState: LinkSyncState, boardId: string, synced: Pick<LinkSync, 'state' | 'text'>): void {
  const previous = linkState.context.linkStateByBoardId.get(boardId);
  linkState.context.linkStateByBoardId.set(boardId, { state: synced.state, text: synced.text });
  if (previous?.state === synced.state && previous.text === synced.text) return;
  if (synced.state === 'broken') linkState.context.logger.warn(`[whiteboard] board ${boardId} cannot sync with its linked folder: ${synced.text}`);
  linkState.context.broadcastControl(linkState.boardStore.snapshotMessage());
}

function forgetLink(linkState: LinkSyncState, boardId: string): void {
  linkState.linkAutosaveByBoardId.get(boardId)?.cancel();
  linkState.linkAutosaveByBoardId.delete(boardId);
  linkState.linkWatchByBoardId.get(boardId)?.watcher.stop();
  linkState.linkWatchByBoardId.delete(boardId);
  linkState.context.linkStateByBoardId.delete(boardId);
  void linkState.linkedBoards.forgetBase(boardId).catch((error: unknown) => linkState.context.logger.warn(`[whiteboard] link base for board ${boardId} could not be forgotten: ${errorMessage(error)}`));
}

function scheduleLinkSync(linkState: LinkSyncState, boardId: string): void {
  if (linkState.linkFollowingStop.signal.aborted) return;
  const existing = linkState.linkAutosaveByBoardId.get(boardId);
  if (existing) { existing.schedule(); return; }
  const timer = createCoalescedTimer({
    mode: 'trailing',
    delayMs: LINK_AUTOSAVE_DELAY_MS,
    run: () => {
      void syncLinkedFolder(linkState, boardId).catch((error: unknown) => linkState.context.logger.warn(`[whiteboard] scheduled linked folder sync for board ${boardId} failed: ${errorMessage(error)}`));
    },
  });
  linkState.linkAutosaveByBoardId.set(boardId, timer);
  timer.schedule();
}

async function watchLinkedFolder(linkState: LinkSyncState, board: Board): Promise<void> {
  const target = await linkState.linkedBoards.watchedFolderOf(board, linkRootOf(linkState.context, board));
  if (linkState.linkFollowingStop.signal.aborted || linkState.context.deletedBoardIds.has(board.id)) return;
  const current = linkState.linkWatchByBoardId.get(board.id);
  if (current?.watcher.active && current.folder === target?.folder && current.inode === target.inode) return;
  current?.watcher.stop();
  linkState.linkWatchByBoardId.delete(board.id);
  if (target === null) return;
  const watcher = createWatchDebounce({
    onChange: () => {
      void syncLinkedFolder(linkState, board.id).catch((error: unknown) => linkState.context.logger.warn(`[whiteboard] watched linked folder sync for board ${board.id} failed: ${errorMessage(error)}`));
    },
    debounceMs: LINK_WATCH_DEBOUNCE_MS,
  });
  if (!watcher.watch(target.folder)) return;
  linkState.linkWatchByBoardId.set(board.id, { ...target, watcher });
  watcher.fire();
}

function linkedCardFoldersOf(context: WhiteboardWiringContext, root: string, media: BoxMedia & { link: MediaLink }): string[] {
  const pageFolder = path.dirname(path.resolve(root, media.link.path));
  if (media.kind !== 'page') return [pageFolder];
  const memberFolders = context.assets.memberPathsOf(media.asset).map((memberPath) => path.dirname(path.resolve(pageFolder, memberPath)));
  return [...new Set([pageFolder, ...memberFolders])];
}

function linkedCardBoxIdsByFolderOf(context: WhiteboardWiringContext, board: Board): Map<string, { root: string; boxIds: Set<string> }> {
  const cardsByFolder = new Map<string, { root: string; boxIds: Set<string> }>();
  const rootOfLink = linkRootsOf(context, board);
  for (const boxId of boardIndexOf(board.elements).linkedBoxIds) {
    const element = board.elements.get(boxId);
    const media = element?.kind === 'box' ? element.media : null;
    const root = media?.link ? rootOfLink(media.link) : null;
    if (!media?.link || root === null) continue;
    for (const folder of linkedCardFoldersOf(context, root, { ...media, link: media.link })) {
      const cards = cardsByFolder.get(folder) ?? { root, boxIds: new Set<string>() };
      cards.boxIds.add(boxId);
      cardsByFolder.set(folder, cards);
    }
  }
  return cardsByFolder;
}

async function nearestWatchableFolderOf(folder: string, root: string): Promise<WatchedFolder | null> {
  for (let candidate = folder; candidate === root || candidate.startsWith(`${root}${path.sep}`); candidate = path.dirname(candidate)) {
    const stat = await fsp.stat(candidate).catch(() => null);
    if (stat?.isDirectory()) return { folder: candidate, inode: stat.ino };
  }
  return null;
}

function stopIdleLinkedCardFollows(linkState: LinkSyncState): void {
  for (const [folder, follow] of linkState.linkedCardFollowByFolder) {
    if (follow.boxIdsByBoardId.size > 0) continue;
    follow.watcher.stop();
    linkState.linkedCardFollowByFolder.delete(folder);
  }
}

function stopFollowingLinkedCardsOf(linkState: LinkSyncState, boardId: string): void {
  for (const follow of linkState.linkedCardFollowByFolder.values()) follow.boxIdsByBoardId.delete(boardId);
  stopIdleLinkedCardFollows(linkState);
}

function linkedCardFollowOf(linkState: LinkSyncState, target: WatchedFolder): { follow: LinkedCardFollow; isNew: boolean } | null {
  const current = linkState.linkedCardFollowByFolder.get(target.folder);
  if (current?.watcher.active && current.inode === target.inode) return { follow: current, isNew: false };
  current?.watcher.stop();
  linkState.linkedCardFollowByFolder.delete(target.folder);
  const boxIdsByBoardId = current?.boxIdsByBoardId ?? new Map<string, Set<string>>();
  const watcher = createWatchDebounce({
    onChange: () => {
      for (const [boardId, boxIds] of boxIdsByBoardId) {
        void syncLinkedCards(linkState, boardId, boxIds)
          .then(() => refollowLinkedCards(linkState, boardId))
          .catch((error: unknown) => linkState.context.logger.warn(`[whiteboard] watched linked cards sync for board ${boardId} failed: ${errorMessage(error)}`));
      }
    },
    debounceMs: LINK_WATCH_DEBOUNCE_MS,
  });
  if (!watcher.watch(target.folder)) return null;
  const follow = { ...target, watcher, boxIdsByBoardId };
  linkState.linkedCardFollowByFolder.set(target.folder, follow);
  return { follow, isNew: true };
}

function refollowLinkedCards(linkState: LinkSyncState, boardId: string): Promise<void> {
  const record = linkState.context.unloadedBoardIds.has(boardId) ? null : linkState.context.recordsByBoardId.get(boardId);
  return record ? followLinkedCards(linkState, record.board) : Promise.resolve();
}

async function followLinkedCardsNow(linkState: LinkSyncState, board: Board): Promise<void> {
  const boxIdsByWatchedFolder = new Map<string, { target: WatchedFolder; boxIds: Set<string> }>();
  for (const [folder, { root, boxIds }] of linkedCardBoxIdsByFolderOf(linkState.context, board)) {
    const target = await nearestWatchableFolderOf(folder, root);
    if (target === null) continue;
    const watched = boxIdsByWatchedFolder.get(target.folder) ?? { target, boxIds: new Set<string>() };
    for (const boxId of boxIds) watched.boxIds.add(boxId);
    boxIdsByWatchedFolder.set(target.folder, watched);
  }
  if (linkState.linkFollowingStop.signal.aborted || linkState.context.deletedBoardIds.has(board.id)) return;
  for (const [folder, follow] of linkState.linkedCardFollowByFolder) {
    if (!boxIdsByWatchedFolder.has(folder)) follow.boxIdsByBoardId.delete(board.id);
  }
  for (const { target, boxIds } of boxIdsByWatchedFolder.values()) {
    const opened = linkedCardFollowOf(linkState, target);
    if (!opened) continue;
    const isNewBoard = !opened.follow.boxIdsByBoardId.has(board.id);
    opened.follow.boxIdsByBoardId.set(board.id, boxIds);
    if (opened.isNew || isNewBoard) opened.follow.watcher.fire();
  }
  stopIdleLinkedCardFollows(linkState);
}

function followLinkedCards(linkState: LinkSyncState, board: Board): Promise<void> {
  const previous = linkState.linkedCardFollowQueueByBoardId.get(board.id) ?? Promise.resolve();
  const run = async (): Promise<void> => {
    try {
      await followLinkedCardsNow(linkState, board);
    } finally {
      if (linkState.linkedCardFollowQueueByBoardId.get(board.id) === next) linkState.linkedCardFollowQueueByBoardId.delete(board.id);
    }
  };
  const next: Promise<void> = previous.then(run, run);
  linkState.linkedCardFollowQueueByBoardId.set(board.id, next);
  return next;
}

function linkStateAfterReply(reply: WhiteboardReply, syncedState: Pick<LinkSync, 'state' | 'text'> | null): Pick<LinkSync, 'state' | 'text'> | null {
  if (reply.status === 200 || syncedState === null || syncedState.state === 'broken') return syncedState;
  const refusalText = 'error' in reply.body ? String(reply.body.error) : `status ${reply.status}`;
  return { state: 'broken', text: `The board could not take its folder: ${refusalText}` };
}

async function settledLinkState(linkState: LinkSyncState, boardId: string, settle: () => Promise<LinkSync>): Promise<LinkSync | null> {
  const settled = await linkState.context.writeQueue.run(boardId, async () => {
    if (linkState.context.deletedBoardIds.has(boardId)) return null;
    try {
      return await settle();
    } catch (error) {
      return { state: 'broken' as const, text: `The linked folder could not be written: ${errorMessage(error)}`, content: null, isFolderChangedMeanwhile: false, settle: null };
    }
  });
  if (settled?.isFolderChangedMeanwhile) scheduleLinkSync(linkState, boardId);
  return settled;
}

async function syncLinkedFolder(linkState: LinkSyncState, boardId: string): Promise<void> {
  if (linkState.linkFollowingStop.signal.aborted) return;
  const record = linkState.context.recordsByBoardId.get(boardId);
  if (!record || record.board.link === null) return;
  let syncedBoard: Board | null = null;
  let syncedState: Pick<LinkSync, 'state' | 'text'> | null = null;
  let settleFolder: LinkSync['settle'] = null;
  const reply = await linkState.boardStore.changeRecord(boardId, async (current) => {
    syncedBoard = current.board;
    const keeper = boardKeepingLinkedFolderOf(linkState, current.board);
    if (keeper) {
      syncedState = { state: 'broken', text: `The board ${keeper.title} already keeps this folder, so this board does not write to it; link this board to another folder` };
      return { ok: false, reply: refusal(409, syncedState.text) };
    }
    const synced = await linkState.linkedBoards.syncBoard(current.board, linkRootOf(linkState.context, current.board));
    if (synced === null) return { ok: false, reply: refusal(409, 'the board is not linked to a folder') };
    if (synced.isFolderChangedMeanwhile) scheduleLinkSync(linkState, boardId);
    syncedState = synced;
    settleFolder = synced.settle;
    const ops = synced.content === null ? [] : boardDiffOps(current.board, synced.content);
    if (ops.length === 0) return { ok: true, record: current, reply: { status: 200, body: { ok: true, version: current.board.version } } };
    const applied = await linkState.ops.applyOpsToRecord(current, ops, OPERATOR_AUTHOR, { isAuthoring: false });
    if (!applied.ok) {
      syncedState = { state: 'broken', text: `The folder's board could not be applied: ${applied.error}` };
      return { ok: false, reply: refusal(400, applied.error) };
    }
    syncedBoard = applied.record.board;
    return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged };
  });
  const settledState = settleFolder && reply.status === 200 ? await settledLinkState(linkState, boardId, settleFolder) : linkStateAfterReply(reply, syncedState);
  if (linkState.context.deletedBoardIds.has(boardId)) return;
  if (syncedBoard) await watchLinkedFolder(linkState, syncedBoard);
  if (settledState) noteLinkState(linkState, boardId, settledState);
}

async function syncLinkedCards(linkState: LinkSyncState, boardId: string, boxIds: Iterable<string>): Promise<LinkStateOfBox[]> {
  if (linkState.linkFollowingStop.signal.aborted) return [];
  const loading = await linkState.boardStore.loadedRecordOf(boardId);
  if (!loading.ok) return [];
  const syncedBoard = loading.record.board;
  const linkedBoxIdsOnBoard = boardIndexOf(syncedBoard.elements).linkedBoxIds;
  const linkedBoxIds = [...boxIds].filter((boxId) => linkedBoxIdsOnBoard.has(boxId));
  if (linkedBoxIds.length === 0) return [];
  const mediaJsonReadByBoxId = new Map(linkedBoxIds.map((boxId) => [boxId, JSON.stringify(mediaOfBoxIn(syncedBoard, boxId))]));
  const synced = await syncLinkedBoxes(syncedBoard, linkedBoxIds, linkRootsOf(linkState.context, syncedBoard), linkState.context.assets);
  if (synced.ops.length === 0) return synced.linkStates;
  const reply = await linkState.boardStore.changeRecord(boardId, async (record) => {
    const freshOps = synced.ops.filter((op) => op.op === 'set' && JSON.stringify(mediaOfBoxIn(record.board, op.id)) === mediaJsonReadByBoxId.get(op.id));
    if (freshOps.length === 0) return { ok: false, reply: refusal(409, 'the linked cards changed while their files were read') };
    const applied = await linkState.ops.applyOpsToRecord(record, freshOps, GLIMMERVOID_AUTHOR, { sessionActedForOf: (elementId) => linkSessionOf(record.board, elementId) });
    if (!applied.ok) return { ok: false, reply: refusal(400, applied.error) };
    return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged };
  });
  if (!reply.body.ok && reply.status !== 409) linkState.context.logger.warn(`[whiteboard] linked cards on board ${boardId} could not follow their files: ${reply.body.error}`);
  return synced.linkStates;
}

async function syncLinks(linkState: LinkSyncState, boardId: string): Promise<LinkStateOfBox[]> {
  await syncLinkedFolder(linkState, boardId);
  const loading = await linkState.boardStore.loadedRecordOf(boardId);
  if (!loading.ok) return [];
  await followLinkedCards(linkState, loading.record.board);
  return syncLinkedCards(linkState, boardId, boardIndexOf(loading.record.board.elements).linkedBoxIds);
}

async function saveLinkedDocOf(linkState: LinkSyncState, boardId: string, boxId: string, text: string, baseAsset: string): Promise<OperatorReply> {
  await linkState.context.whenLoaded();
  const found = linkState.boardStore.findBoardId(boardId, null);
  if (!found.ok) return operatorReplyOf(found.reply);
  let isConflict = false;
  let savedMedia: BoxMedia | null = null;
  const reply = await linkState.boardStore.changeRecord(found.boardId, async (record) => {
    const saved = await saveLinkedDoc(record.board, boxId, linkRootsOf(linkState.context, record.board), text, baseAsset, linkState.context.assets);
    if (!saved.ok) {
      isConflict = saved.isConflict;
      return { ok: false, reply: refusal(isConflict ? 409 : 400, saved.error) };
    }
    const applied = await linkState.ops.applyOpsToRecord(record, [saved.op], OPERATOR_AUTHOR);
    if (!applied.ok) return { ok: false, reply: refusal(400, `the file was saved, but the card could not take it: ${applied.error}`) };
    savedMedia = saved.media;
    return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged };
  });
  const operatorReply = operatorReplyOf(reply);
  if (isConflict) await syncLinks(linkState, found.boardId);
  if (!operatorReply.ok) return { ...operatorReply, isConflict };
  return savedMedia ? { ...operatorReply, savedMedia } : operatorReply;
}

async function followLinkedFolders(linkState: LinkSyncState): Promise<void> {
  await linkState.context.whenLoaded();
  await Promise.all([...linkState.context.recordsByBoardId.values()].filter((record) => linkRootOf(linkState.context, record.board) !== null).map(async (record) => {
    const loading = await linkState.boardStore.loadedRecordOf(record.board.id);
    if (loading.ok) await followLinkedCards(linkState, loading.record.board);
  }));
  await Promise.all([...linkState.context.recordsByBoardId.values()].filter((record) => record.board.link !== null).map((record) => syncLinkedFolder(linkState, record.board.id)));
}

function stopFollowingLinkedFolders(linkState: LinkSyncState): void {
  linkState.linkFollowingStop.abort();
  for (const timer of linkState.linkAutosaveByBoardId.values()) timer.cancel();
  linkState.linkAutosaveByBoardId.clear();
  for (const { watcher } of linkState.linkWatchByBoardId.values()) watcher.stop();
  linkState.linkWatchByBoardId.clear();
  for (const { watcher } of linkState.linkedCardFollowByFolder.values()) watcher.stop();
  linkState.linkedCardFollowByFolder.clear();
}

function createWhiteboardLinkSync(context: WhiteboardWiringContext, boardStore: WhiteboardBoardStore, ops: WhiteboardOps) {
  const linkState: LinkSyncState = {
    context, boardStore, ops,
    linkedBoards: createLinkedBoards({ boardsRoot: context.boardsRoot, assets: context.assets, logger: context.logger }),
    linkedFolderKeeperIdByKey: new Map(), linkAutosaveByBoardId: new Map(), linkWatchByBoardId: new Map(),
    linkFollowingStop: new AbortController(), linkedCardFollowByFolder: new Map(), linkedCardFollowQueueByBoardId: new Map(),
  };
  return {
    linkRootOf: (board: Board) => linkRootOf(context, board),
    boardSharingLinkedFolderOf: (before: Board, after: Board) => boardSharingLinkedFolderOf(context, before, after),
    isLinkedFolderKeeper: (board: Board) => boardKeepingLinkedFolderOf(linkState, board) === null,
    onBoardCommitted: (before: Board, after: Board): void => {
      void followLinkedCards(linkState, after).catch((error: unknown) => context.logger.warn(`[whiteboard] linked cards on board ${after.id} could not be followed: ${errorMessage(error)}`));
      if (before.link !== after.link) forgetLink(linkState, after.id);
      if (after.link !== null) scheduleLinkSync(linkState, after.id);
    },
    onBoardDeleted: async (board: Board, isKeeper: boolean): Promise<void> => {
      if (isKeeper) {
        await linkState.linkedBoards.removeFolder(board, linkRootOf(context, board))
          .catch((error: unknown) => context.logger.warn(`[whiteboard] the linked folder of board ${board.id} could not be removed: ${errorMessage(error)}`));
      }
      forgetLink(linkState, board.id);
      stopFollowingLinkedCardsOf(linkState, board.id);
    },
    syncLinks: (boardId: string) => syncLinks(linkState, boardId),
    saveLinkedDocOf: (boardId: string, boxId: string, text: string, baseAsset: string) => saveLinkedDocOf(linkState, boardId, boxId, text, baseAsset),
    followLinkedFolders: () => followLinkedFolders(linkState),
    stopFollowingLinkedFolders: () => stopFollowingLinkedFolders(linkState),
  };
}

export { createWhiteboardLinkSync };
