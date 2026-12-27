import fsp from 'node:fs/promises';
import path from 'node:path';

import { BoardRecord, GlobalBoardPin } from '../../shared/contracts/whiteboard.ts';
import type { Board, BoardSummary } from '../../shared/contracts/whiteboard.ts';
import type { UnsentServerMessageOf } from '../../shared/contracts/control-messages.ts';
import { createBoard } from '../../shared/contracts/whiteboard-ops-core.ts';
import { assetIdsOf } from '../../shared/whiteboard-board-index.ts';
import { forgetBoardRenders } from './board-picture.ts';
import type { OpenStepLog } from './board-tile-service.ts';
import type { ChangedElement } from './layout-client.ts';
import {
  globalBoardIdOf, globalBoardIdsInJoinOrder, isFiledFor, resolveBoardRef, summarizeBoard, unlinkedBoardIdsInChoiceOrder, upgradedBoardRecord,
} from '../core/whiteboard-store-core.ts';
import { createJsonStateStore, loadJsonStateFile } from '../json-file.ts';
import { errorMessage } from '../../shared/text.ts';
import { BOARD_STORE_FILENAME } from './board-store-core.ts';
import {
  BOARD_FILE_EXTENSION, DAMAGED_BOARD_TEXT, DELETED_BOARD_TEXT, LINK_NOT_SYNCED_TEXT, PUT_GUIDE, RENDERS_FOLDER_NAME, UNREADABLE_BOARD_TEXT,
  refusal,
} from './whiteboard-wiring-context.ts';
import type { RecordChange, RecordLoad, StagedWrite, WhiteboardCaller, WhiteboardReply, WhiteboardWiringContext } from './whiteboard-wiring-context.ts';

const GLOBAL_BOARD_FILENAME = 'global-board.state';
const GLOBAL_BOARD_PIN_UNREADABLE_TEXT = 'which board every session shares could not be read, so no board was made; try again';
const MIGRATED_JSON_FOLDER_NAME = 'migrated-json';
const OLDER_READER_PICTURE_GUARD = `boards${BOARD_FILE_EXTENSION}.corrupt-moved-to-boards-sqlite`;
const RETIRED_EXPORTS_FOLDER_NAME = 'exports';
const DAMAGED_ROWS = Symbol('damaged element rows');

type StoredBoardsRead = { state: 'unread' } | { state: 'rereading'; done: Promise<void> } | { state: 'read' };

interface BoardStoreHooks {
  onBoardCommitted(before: Board, after: Board): void;
  onBoardDeleted(board: Board, isKeeper: boolean): Promise<void>;
  isLinkedFolderKeeper(board: Board): boolean;
  releaseAttachmentsTo(boardIds: ReadonlySet<string>): Promise<void>;
}

interface BoardStoreState {
  context: WhiteboardWiringContext;
  hooks: BoardStoreHooks;
  globalBoardStore: ReturnType<typeof createJsonStateStore<{ boardId: string }>>;
  pinnedGlobalBoardId: string | null;
  globalBoardPinState: 'unread' | 'missing' | 'stored';
  isEveryBoardLoaded: boolean;
  storedBoardsRead: StoredBoardsRead;
}

function parseBoardRecord(parsedInput: unknown): BoardRecord | null {
  const parsed = BoardRecord.safeParse(upgradedBoardRecord(parsedInput));
  return parsed.success ? parsed.data : null;
}

function elementChangesOf(staged: StagedWrite): ChangedElement[] | null {
  if (staged.reslottedFollowers.length > 0) return null;
  return Object.entries(staged.diff.elements).map(([id, change]) => ({ id, after: staged.afterById.get(id) ?? null, isAppended: change[0] === 'put' }));
}

function unfiledOnceUnlinked(before: BoardRecord, after: BoardRecord): BoardRecord {
  if (before.board.link === null || after.board.link !== null || after.board.project === null) return after;
  return { ...after, board: { ...after.board, project: null } };
}

function filedUnder(record: BoardRecord, project: string): BoardRecord {
  if (record.board.project !== null || record.board.link === null) return record;
  return { ...record, board: { ...record.board, project } };
}

function noteElementWriter(context: WhiteboardWiringContext, boardId: string, elementId: string, writer: string | null): void {
  const writerByElementId = context.writerByElementIdByBoardId.get(boardId) ?? new Map<string, string>();
  context.writerByElementIdByBoardId.set(boardId, writerByElementId);
  const previousWriter = writerByElementId.get(elementId);
  if (previousWriter !== undefined) context.writtenIdsByBoardIdBySessionId.get(previousWriter)?.get(boardId)?.delete(elementId);
  writerByElementId.delete(elementId);
  if (writer === null) return;
  writerByElementId.set(elementId, writer);
  const writtenByBoardId = context.writtenIdsByBoardIdBySessionId.get(writer) ?? new Map<string, Set<string>>();
  const written = writtenByBoardId.get(boardId) ?? new Set<string>();
  written.add(elementId);
  writtenByBoardId.set(boardId, written);
  context.writtenIdsByBoardIdBySessionId.set(writer, writtenByBoardId);
}

function noteStagedWriters(context: WhiteboardWiringContext, boardId: string, staged: StagedWrite): void {
  for (const [elementId, change] of Object.entries(staged.diff.elements)) {
    const isRemoved = change[0] === 'remove' || !staged.afterById.get(elementId);
    if (isRemoved) noteElementWriter(context, boardId, elementId, null);
    if (!isRemoved && staged.writtenBy !== null) noteElementWriter(context, boardId, elementId, staged.writtenBy);
  }
}

function forgetBoardWriters(context: WhiteboardWiringContext, boardId: string): void {
  for (const elementId of [...context.writerByElementIdByBoardId.get(boardId)?.keys() ?? []]) noteElementWriter(context, boardId, elementId, null);
  context.writerByElementIdByBoardId.delete(boardId);
}

function keepPicturesWhileUnloaded(storeState: BoardStoreState, filename: string): void {
  storeState.isEveryBoardLoaded = false;
  storeState.context.logger.warn(`[whiteboard] board pictures are kept, not cleared, while ${filename} is not loaded`);
}

async function sweepUnusedAssets(storeState: BoardStoreState): Promise<number> {
  if (!storeState.isEveryBoardLoaded) return 0;
  const { store, logger, displayAssetIds, assets, recordsByBoardId, unloadedBoardIds } = storeState.context;
  const storedAssetIds = await store.assetIds().catch((error: unknown) => {
    logger.warn(`[whiteboard] board pictures are kept, not cleared, while the stored boards cannot be read: ${errorMessage(error)}`);
    return null;
  });
  const shownAssetIds = displayAssetIds();
  if (!storedAssetIds || !shownAssetIds) return 0;
  return assets.sweep(new Set([...storedAssetIds, ...shownAssetIds, ...[...recordsByBoardId.values()].flatMap(({ board }) => (unloadedBoardIds.has(board.id) ? [] : [...assetIdsOf(board)]))]));
}

function loadedRecordOf(storeState: BoardStoreState, boardId: string, openSteps?: OpenStepLog): Promise<RecordLoad> {
  const { recordsByBoardId, unloadedBoardIds, loadingByBoardId } = storeState.context;
  const record = recordsByBoardId.get(boardId);
  if (!record) return Promise.resolve({ ok: false, reply: refusal(404, DELETED_BOARD_TEXT) });
  if (!unloadedBoardIds.has(boardId)) return Promise.resolve({ ok: true, record });
  const loading = loadingByBoardId.get(boardId) ?? loadElementsOf(storeState, record, openSteps);
  loadingByBoardId.set(boardId, loading);
  return loading;
}

async function loadElementsOf(storeState: BoardStoreState, head: BoardRecord, openSteps?: OpenStepLog): Promise<RecordLoad> {
  const { store, logger, loadingByBoardId, recordsByBoardId, unloadedBoardIds } = storeState.context;
  const boardId = head.board.id;
  const stored = await store.loadElements(head, openSteps?.mark).then((record) => record ?? DAMAGED_ROWS, (error: unknown) => {
    logger.warn(`[whiteboard] board ${boardId} could not be read: ${errorMessage(error)}`);
    return null;
  });
  loadingByBoardId.delete(boardId);
  const current = recordsByBoardId.get(boardId);
  if (!current) return { ok: false, reply: refusal(404, DELETED_BOARD_TEXT) };
  if (!unloadedBoardIds.has(boardId)) return { ok: true, record: current };
  if (!stored) return { ok: false, reply: refusal(503, UNREADABLE_BOARD_TEXT) };
  if (stored === DAMAGED_ROWS) {
    logger.warn(`[whiteboard] board ${boardId} has stored elements that cannot be parsed, so it refuses reads and edits`);
    return { ok: false, reply: refusal(500, DAMAGED_BOARD_TEXT) };
  }
  const record = { ...current, board: { ...current.board, elements: stored.board.elements } };
  recordsByBoardId.set(boardId, record);
  unloadedBoardIds.delete(boardId);
  return { ok: true, record };
}

async function moveMigratedFiles(storeState: BoardStoreState, filenames: readonly string[]): Promise<void> {
  const { boardsRoot, logger } = storeState.context;
  const migratedRoot = path.join(boardsRoot, MIGRATED_JSON_FOLDER_NAME);
  const isFolderReady = await fsp.mkdir(migratedRoot, { recursive: true, mode: 0o700 }).then(() => true, (error: unknown) => {
    logger.warn(`[whiteboard] ${filenames.length} board file(s) are in the board store but stayed in place: ${errorMessage(error)}`);
    return false;
  });
  if (!isFolderReady) return;
  for (const filename of filenames) {
    await fsp.rename(path.join(boardsRoot, filename), path.join(migratedRoot, filename)).catch((error: unknown) => {
      logger.warn(`[whiteboard] ${filename} is in the board store but stayed in place: ${errorMessage(error)}`);
    });
  }
}

async function migrateJsonBoards(storeState: BoardStoreState): Promise<void> {
  const { boardsRoot, logger, recordsByBoardId, store } = storeState.context;
  const filenames = await fsp.readdir(boardsRoot).catch((error: NodeJS.ErrnoException): string[] | null => (error.code === 'ENOENT' ? [] : null));
  if (filenames === null) { keepPicturesWhileUnloaded(storeState, boardsRoot); return; }
  const migratedFilenames: string[] = [];
  const importedRecords: BoardRecord[] = [];
  for (const filename of filenames) {
    if (filename === OLDER_READER_PICTURE_GUARD) continue;
    if (filename.includes(`${BOARD_FILE_EXTENSION}.corrupt-`) || filename.startsWith(`${BOARD_STORE_FILENAME}.corrupt-`)) keepPicturesWhileUnloaded(storeState, filename);
    if (!filename.endsWith(BOARD_FILE_EXTENSION)) continue;
    const outcome = await loadJsonStateFile({ filePath: path.join(boardsRoot, filename), parse: parseBoardRecord });
    if (outcome.status === 'loaded' && `${outcome.value.board.id}${BOARD_FILE_EXTENSION}` === filename) {
      migratedFilenames.push(filename);
      if (!recordsByBoardId.has(outcome.value.board.id)) importedRecords.push(outcome.value);
      continue;
    }
    if (outcome.status === 'missing') continue;
    logger.warn(`[whiteboard] ${filename} was not loaded: ${outcome.status}`);
    keepPicturesWhileUnloaded(storeState, filename);
  }
  if (migratedFilenames.length === 0) return;
  try {
    await store.saveMany(importedRecords);
  } catch (error) {
    logger.warn(`[whiteboard] ${importedRecords.length} board file(s) could not be moved into the board store: ${errorMessage(error)}`);
    keepPicturesWhileUnloaded(storeState, MIGRATED_JSON_FOLDER_NAME);
    return;
  }
  for (const record of importedRecords) recordsByBoardId.set(record.board.id, record);
  await moveMigratedFiles(storeState, migratedFilenames);
}

async function pinGlobalBoard(storeState: BoardStoreState, boardId: string): Promise<void> {
  if (storeState.pinnedGlobalBoardId === boardId && storeState.globalBoardPinState === 'stored') return;
  storeState.pinnedGlobalBoardId = boardId;
  const pin = { boardId };
  if (await storeState.globalBoardStore.write(pin, () => `${JSON.stringify(pin, null, 2)}\n`)) storeState.globalBoardPinState = 'stored';
}

async function archiveExtraUnlinkedBoards(storeState: BoardStoreState): Promise<void> {
  const nowMs = storeState.context.now();
  const [globalBoardId, ...extraBoardIds] = unlinkedBoardIdsInChoiceOrder(storeState.context.recordsByBoardId.values(), nowMs);
  if (extraBoardIds.length > 0) await storeState.hooks.releaseAttachmentsTo(new Set(extraBoardIds));
  await Promise.all(extraBoardIds.map((boardId) => changeHead(storeState, boardId, (current) => (current.board.archivedAt === null ? { ...current, board: { ...current.board, archivedAt: nowMs } } : current))));
  if (globalBoardId === undefined) return;
  await pinGlobalBoard(storeState, globalBoardId);
  if (storeState.context.recordsByBoardId.get(globalBoardId)?.board.project === null) return;
  await changeHead(storeState, globalBoardId, (current) => ({ ...current, board: { ...current.board, project: null } }));
}

async function readGlobalBoardPin(storeState: BoardStoreState): Promise<boolean> {
  if (storeState.globalBoardPinState !== 'unread') return true;
  await storeState.globalBoardStore.load();
  if (storeState.globalBoardPinState === 'unread') return false;
  if (storeState.globalBoardPinState === 'missing') await archiveExtraUnlinkedBoards(storeState);
  return true;
}

async function loadBoards(storeState: BoardStoreState): Promise<void> {
  const { store, logger, boardsRoot, recordsByBoardId, unloadedBoardIds } = storeState.context;
  const stored = await store.loadHeads().catch((error: unknown) => {
    logger.warn(`[whiteboard] the board store could not be read: ${errorMessage(error)}`);
    return null;
  });
  if (!stored) { keepPicturesWhileUnloaded(storeState, boardsRoot); return; }
  await fsp.writeFile(path.join(boardsRoot, OLDER_READER_PICTURE_GUARD), '', { mode: 0o600 }).catch((error: unknown) => {
    logger.warn(`[whiteboard] an older Glimmervoid started on ${boardsRoot} could clear board pictures: ${errorMessage(error)}`);
  });
  for (const record of stored.records) {
    recordsByBoardId.set(record.board.id, record);
    unloadedBoardIds.add(record.board.id);
  }
  for (const boardId of stored.unreadableBoardIds) keepPicturesWhileUnloaded(storeState, `board ${boardId}`);
  const elementWriters = await store.elementWriters().catch((error: unknown) => {
    logger.warn(`[whiteboard] who wrote each board element could not be read, so the board layout check forgets writes from before this start: ${errorMessage(error)}`);
    return [];
  });
  for (const { boardId, elementId, writtenBy } of elementWriters) noteElementWriter(storeState.context, boardId, elementId, writtenBy);
  await migrateJsonBoards(storeState);
  await readGlobalBoardPin(storeState);
  storeState.storedBoardsRead = { state: 'read' };
}

function summaryOf(context: WhiteboardWiringContext, record: BoardRecord, nowMs: number): BoardSummary {
  const { link } = record.board;
  const linkState = context.linkStateByBoardId.get(record.board.id) ?? { state: 'file-ahead' as const, text: LINK_NOT_SYNCED_TEXT };
  return summarizeBoard(record, nowMs, link === null ? null : { path: link, ...linkState });
}

function snapshotMessage(storeState: BoardStoreState): UnsentServerMessageOf<'whiteboards-snapshot'> {
  const nowMs = storeState.context.now();
  const records = [...storeState.context.recordsByBoardId.values()];
  return { type: 'whiteboards-snapshot', boards: records.map((record) => summaryOf(storeState.context, record, nowMs)), globalBoardId: globalBoardIdOf(records, nowMs, storeState.pinnedGlobalBoardId) };
}

function broadcastSummariesIfChanged(storeState: BoardStoreState, before: BoardRecord | null, after: BoardRecord | null): void {
  const nowMs = storeState.context.now();
  const summaryBefore = before ? JSON.stringify(summaryOf(storeState.context, before, nowMs)) : null;
  const summaryAfter = after ? JSON.stringify(summaryOf(storeState.context, after, nowMs)) : null;
  if (summaryBefore === summaryAfter) return;
  storeState.context.broadcastControl(snapshotMessage(storeState));
}

async function saveRecordInSlot(storeState: BoardStoreState, current: BoardRecord, next: BoardRecord, staged: StagedWrite | null): Promise<boolean> {
  const { store, logger, recordsByBoardId } = storeState.context;
  const boardId = current.board.id;
  try {
    await store.save(current, next, staged);
  } catch (error) {
    logger.warn(`[whiteboard] board ${boardId} could not be saved: ${errorMessage(error)}`);
    return false;
  }
  staged?.commit();
  if (staged) noteStagedWriters(storeState.context, boardId, staged);
  const latest = recordsByBoardId.get(boardId);
  const isLoadedMeanwhile = latest !== undefined && latest !== current && next.board.elements === current.board.elements;
  recordsByBoardId.set(boardId, isLoadedMeanwhile ? { ...next, board: { ...next.board, elements: latest.board.elements } } : next);
  return true;
}

function changeRecord(storeState: BoardStoreState, boardId: string, change: (record: BoardRecord) => RecordChange | Promise<RecordChange>): Promise<WhiteboardReply> {
  return storeState.context.writeQueue.run(boardId, async () => {
    const loading = await loadedRecordOf(storeState, boardId);
    if (!loading.ok) return loading.reply;
    const current = loading.record;
    await storeState.context.tiles.hold(current.board);
    const outcome = await change(current);
    if (!outcome.ok || outcome.record === current) return outcome.reply;
    const nextRecord = unfiledOnceUnlinked(current, outcome.record);
    const elementChanges = outcome.staged ? elementChangesOf(outcome.staged) : null;
    if (!(await saveRecordInSlot(storeState, current, nextRecord, outcome.staged ?? null))) return refusal(500, 'the board could not be saved, so nothing changed');
    const layout = nextRecord.board !== current.board ? await storeState.context.tiles.advance(nextRecord.board, elementChanges, outcome.patch?.author ?? null) : null;
    const committed = outcome.replyAfterCommit?.(nextRecord, layout) ?? { reply: outcome.reply };
    storeState.hooks.onBoardCommitted(current.board, nextRecord.board);
    broadcastSummariesIfChanged(storeState, current, nextRecord);
    return outcome.patch ? { ...committed.reply, patch: outcome.patch } : committed.reply;
  });
}

async function changeHead(storeState: BoardStoreState, boardId: string, nextOf: (current: BoardRecord) => BoardRecord): Promise<void> {
  await storeState.context.writeQueue.run(boardId, async () => {
    const current = storeState.context.recordsByBoardId.get(boardId);
    if (!current) return;
    const next = nextOf(current);
    if (next === current) return;
    if (await saveRecordInSlot(storeState, current, next, null)) broadcastSummariesIfChanged(storeState, current, next);
  });
}

function findBoardId(context: WhiteboardWiringContext, ref: string, callerProject: string | null): { ok: true; boardId: string } | { ok: false; reply: WhiteboardReply } {
  if (context.deletedBoardIds.has(ref)) return { ok: false, reply: refusal(404, DELETED_BOARD_TEXT) };
  const byId = context.recordsByBoardId.get(ref);
  if (byId) return { ok: true, boardId: byId.board.id };
  const searched = [...context.recordsByBoardId.values()].filter((record) => callerProject === null || isFiledFor(record, callerProject));
  const resolved = resolveBoardRef(searched.map((record) => record.board), ref);
  if ('error' in resolved) return { ok: false, reply: refusal(404, resolved.error) };
  return { ok: true, boardId: resolved.id };
}

async function readableGlobalBoardIdOf(storeState: BoardStoreState): Promise<{ ok: true; boardId: string | null } | { ok: false; reply: WhiteboardReply }> {
  if (!(await readGlobalBoardPin(storeState))) return { ok: false, reply: refusal(503, GLOBAL_BOARD_PIN_UNREADABLE_TEXT) };
  const boardIds = globalBoardIdsInJoinOrder(storeState.context.recordsByBoardId.values(), storeState.context.now(), storeState.pinnedGlobalBoardId);
  for (const boardId of boardIds) {
    const loading = await loadedRecordOf(storeState, boardId);
    if (!loading.ok && loading.reply.status === 503) return { ok: false, reply: loading.reply };
    if (!loading.ok) continue;
    await pinGlobalBoard(storeState, boardId);
    return { ok: true, boardId };
  }
  return { ok: true, boardId: null };
}

function rereadStoredBoards(storeState: BoardStoreState): void {
  if (storeState.storedBoardsRead.state !== 'unread') return;
  const done = loadBoards(storeState)
    .finally(() => {
      if (storeState.storedBoardsRead.state === 'read') {
        storeState.context.broadcastControl(snapshotMessage(storeState));
        return;
      }
      storeState.storedBoardsRead = { state: 'unread' };
    })
    .catch((error: unknown) => storeState.context.logger.warn(`[whiteboard] board store reread ended with an error: ${errorMessage(error)}`));
  storeState.storedBoardsRead = { state: 'rereading', done };
}

async function saveNewRecord(storeState: BoardStoreState, record: BoardRecord): Promise<WhiteboardReply> {
  if (storeState.storedBoardsRead.state !== 'read') {
    rereadStoredBoards(storeState);
    return refusal(503, 'the stored boards are not read yet, so the board was not created; try again in a few seconds');
  }
  const boardId = record.board.id;
  storeState.context.recordsByBoardId.set(boardId, record);
  try {
    await storeState.context.writeQueue.run(boardId, () => storeState.context.store.save(null, record));
  } catch (error) {
    storeState.context.recordsByBoardId.delete(boardId);
    storeState.context.logger.warn(`[whiteboard] board ${boardId} could not be created: ${errorMessage(error)}`);
    return refusal(500, 'the board could not be saved, so it was not created');
  }
  broadcastSummariesIfChanged(storeState, null, record);
  return { status: 200, body: { ok: true, board: summaryOf(storeState.context, record, storeState.context.now()), note: PUT_GUIDE } };
}

function createBoardFor(storeState: BoardStoreState, creator: WhiteboardCaller | null, title: string, { alsoConnectedSessionIds = [], project = creator?.project ?? null }: { alsoConnectedSessionIds?: readonly string[]; project?: string | null } = {}): Promise<WhiteboardReply> {
  const boardId = storeState.context.newBoardId();
  const connectedSessionIds = creator ? [creator.id, ...alsoConnectedSessionIds] : [...alsoConnectedSessionIds];
  const cursorBySessionId: Record<string, number> = Object.fromEntries(connectedSessionIds.map((sessionId) => [sessionId, 0]));
  const board = createBoard({ id: boardId, title, nowMs: storeState.context.now(), codeSessionId: creator?.id ?? null, project });
  return saveNewRecord(storeState, { board, log: [], cursorBySessionId, createdBy: creator?.id ?? null });
}

async function openOrCreateGlobalBoard(storeState: BoardStoreState, title: string): Promise<WhiteboardReply> {
  const existing = await readableGlobalBoardIdOf(storeState);
  if (!existing.ok) return existing.reply;
  const existingRecord = existing.boardId === null ? undefined : storeState.context.recordsByBoardId.get(existing.boardId);
  if (existingRecord) return { status: 200, body: { ok: true, board: summaryOf(storeState.context, existingRecord, storeState.context.now()), note: PUT_GUIDE } };
  const created = await createBoardFor(storeState, null, title, { project: null });
  if (created.body.ok && 'board' in created.body) await pinGlobalBoard(storeState, created.body.board.id);
  return created;
}

async function deleteRecordInSlot(storeState: BoardStoreState, current: BoardRecord): Promise<WhiteboardReply> {
  const { boardsRoot, store, logger, recordsByBoardId, unloadedBoardIds, deletedBoardIds, tiles, broadcastControl } = storeState.context;
  const boardId = current.board.id;
  const isLinkedFolderKeeper = storeState.hooks.isLinkedFolderKeeper(current.board);
  try {
    await fsp.rm(path.join(boardsRoot, `${boardId}${BOARD_FILE_EXTENSION}`), { force: true });
    await store.remove(boardId);
  } catch (error) {
    logger.warn(`[whiteboard] board ${boardId} could not be deleted: ${errorMessage(error)}`);
    return refusal(500, 'the board could not be deleted, so it is still here');
  }
  recordsByBoardId.delete(boardId);
  unloadedBoardIds.delete(boardId);
  deletedBoardIds.add(boardId);
  forgetBoardWriters(storeState.context, boardId);
  await storeState.hooks.onBoardDeleted(current.board, isLinkedFolderKeeper);
  tiles.forgetBoard(boardId);
  void forgetBoardRenders(path.join(boardsRoot, RENDERS_FOLDER_NAME), boardId).catch((error: unknown) => logger.warn(`[whiteboard] cached renders for board ${boardId} could not be removed: ${errorMessage(error)}`));
  void fsp.rm(path.join(boardsRoot, RETIRED_EXPORTS_FOLDER_NAME, `${boardId}.glimmerboard`), { force: true }).catch((error: unknown) => logger.warn(`[whiteboard] retired export for board ${boardId} could not be removed: ${errorMessage(error)}`));
  broadcastControl({ type: 'whiteboard-removed', boardId });
  broadcastSummariesIfChanged(storeState, current, null);
  void sweepUnusedAssets(storeState).catch((error: unknown) => logger.warn(`[whiteboard] unused whiteboard assets could not be swept after deleting board ${boardId}: ${errorMessage(error)}`));
  return { status: 200, body: { ok: true, version: current.board.version } };
}

function removeBoard(storeState: BoardStoreState, boardId: string): Promise<WhiteboardReply> {
  return storeState.context.writeQueue.run(boardId, async () => {
    const current = storeState.context.recordsByBoardId.get(boardId);
    if (!current) return refusal(404, DELETED_BOARD_TEXT);
    return deleteRecordInSlot(storeState, current);
  });
}

function fileInProjectQueue(storeState: BoardStoreState, boardId: string, projectOfRecord: (record: BoardRecord) => string | null): Promise<void> {
  const record = storeState.context.recordsByBoardId.get(boardId);
  const project = record && record.board.project === null && record.board.link !== null ? projectOfRecord(record) : null;
  if (project === null) return Promise.resolve();
  return storeState.context.globalBoardQueue.run(() => changeHead(storeState, boardId, (current) => filedUnder(current, project)));
}

async function fileUnfiledBoards(storeState: BoardStoreState): Promise<void> {
  await storeState.context.whenLoaded();
  const knownProjectOf = (record: BoardRecord): string | null => [record.createdBy, record.board.codeSessionId, ...Object.keys(record.cursorBySessionId)]
    .filter((sessionId) => sessionId !== null)
    .map(storeState.context.projectOf)
    .find((project) => project !== null) ?? null;
  const unfiledNewestFirst = [...storeState.context.recordsByBoardId.values()].filter((record) => record.board.project === null).sort((left, right) => right.board.updatedAt - left.board.updatedAt);
  for (const { board } of unfiledNewestFirst) await fileInProjectQueue(storeState, board.id, knownProjectOf);
}

async function waitForReread(storeState: BoardStoreState): Promise<void> {
  if (storeState.storedBoardsRead.state === 'rereading') {
    await storeState.storedBoardsRead.done.catch((error: unknown) => storeState.context.logger.warn(`[whiteboard] board store reread ended with an error during close: ${errorMessage(error)}`));
  }
}

function createWhiteboardBoardStore(context: WhiteboardWiringContext, hooks: BoardStoreHooks) {
  const storeState: BoardStoreState = {
    context, hooks, pinnedGlobalBoardId: null, globalBoardPinState: 'unread', isEveryBoardLoaded: true, storedBoardsRead: { state: 'unread' },
    globalBoardStore: createJsonStateStore({
      name: 'global board', filePath: path.join(context.boardsRoot, GLOBAL_BOARD_FILENAME),
      parse: (parsedInput) => GlobalBoardPin.safeParse(parsedInput).data ?? null,
      adopt: (pin) => {
        storeState.pinnedGlobalBoardId = pin?.boardId ?? null;
        storeState.globalBoardPinState = pin === null ? 'missing' : 'stored';
      },
      warn: (message, fields) => context.logger.warn(`[whiteboard] ${message} ${JSON.stringify(fields)}`),
    }),
  };
  return {
    loadBoards: () => loadBoards(storeState),
    sweepUnusedAssets: () => sweepUnusedAssets(storeState),
    loadedRecordOf: (boardId: string, openSteps?: OpenStepLog) => loadedRecordOf(storeState, boardId, openSteps),
    loadedBoardOf: async (boardId: string): Promise<Board | null> => {
      const loading = await loadedRecordOf(storeState, boardId);
      return loading.ok ? loading.record.board : null;
    },
    readGlobalBoardPin: () => readGlobalBoardPin(storeState),
    pinGlobalBoard: (boardId: string) => pinGlobalBoard(storeState, boardId),
    pinnedGlobalBoardId: () => storeState.pinnedGlobalBoardId,
    summaryOf: (record: BoardRecord, nowMs: number) => summaryOf(context, record, nowMs),
    snapshotMessage: () => snapshotMessage(storeState),
    changeRecord: (boardId: string, change: (record: BoardRecord) => RecordChange | Promise<RecordChange>) => changeRecord(storeState, boardId, change),
    changeHead: (boardId: string, nextOf: (current: BoardRecord) => BoardRecord) => changeHead(storeState, boardId, nextOf),
    findBoardId: (ref: string, callerProject: string | null) => findBoardId(context, ref, callerProject),
    createBoardFor: (creator: WhiteboardCaller | null, title: string, options?: { alsoConnectedSessionIds?: readonly string[]; project?: string | null }) => createBoardFor(storeState, creator, title, options),
    openOrCreateGlobalBoard: (title: string) => openOrCreateGlobalBoard(storeState, title),
    removeBoard: (boardId: string) => removeBoard(storeState, boardId),
    fileInProjectQueue: (boardId: string, projectOfRecord: (record: BoardRecord) => string | null) => fileInProjectQueue(storeState, boardId, projectOfRecord),
    fileUnfiledBoards: () => fileUnfiledBoards(storeState),
    waitForReread: () => waitForReread(storeState),
  };
}

type WhiteboardBoardStore = ReturnType<typeof createWhiteboardBoardStore>;

export { createWhiteboardBoardStore, GLOBAL_BOARD_PIN_UNREADABLE_TEXT };
export type { WhiteboardBoardStore };
