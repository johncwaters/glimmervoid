import path from 'node:path';
import type { BoardOpenStep } from '../../shared/contracts/telemetry.ts';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

import { boardStoreWorkerPath } from '../runtime-paths.ts';
import { createWorkerRequests } from '../worker-requests.ts';
import { BOARD_STORE_FILENAME, ELEMENT_PAGE_SIZE, StoreReply, boardDeltaOf, headRowsOf, recordOfRows } from './board-store-core.ts';
import type { ElementWriter, StagedElements } from './board-store-core.ts';
import type { Rect, StoreRequestBody } from './board-store-core.ts';
import { WHITEBOARD_LIMITS } from '../../shared/contracts/whiteboard.ts';
import type { BoardRecord } from '../../shared/contracts/whiteboard.ts';
import { elementTableOf, elementTableOfStoredRows } from '../../shared/contracts/whiteboard-element-table.ts';
import type { ElementTable, StoredElementRow } from '../../shared/contracts/whiteboard-element-table.ts';
import { indexBoardInSlices } from '../../shared/whiteboard-board-index.ts';

type StoreAnswer = Extract<StoreReply, { ok: true }>;

interface BoardStore {
  loadHeads(): Promise<{ records: BoardRecord[]; unreadableBoardIds: string[] }>;
  loadElements(head: BoardRecord, markStep?: (step: BoardOpenStep, fields: Record<string, number>) => void): Promise<BoardRecord | null>;
  assetIds(): Promise<Set<string>>;
  boardIds(): Promise<Set<string>>;
  elementWriters(): Promise<ElementWriter[]>;
  save(before: BoardRecord | null, after: BoardRecord, staged?: StagedElements | null): Promise<void>;
  saveMany(records: readonly BoardRecord[]): Promise<void>;
  remove(boardId: string): Promise<void>;
  setRects(boardId: string, rectsByElementId: Record<string, Rect>): Promise<void>;
  queryRegion(boardId: string, region: Rect, limit: number): Promise<string[]>;
  searchText(boardId: string, query: string, limit: number): Promise<string[]>;
  close(): Promise<void>;
}

function createBoardStore(boardsRoot: string): BoardStore {
  const databasePath = path.join(boardsRoot, BOARD_STORE_FILENAME);
  const { request, stopWhenIdle } = createWorkerRequests<StoreRequestBody, StoreAnswer>({
    workerLabel: 'the board store',
    startWorker: () => new Worker(boardStoreWorkerPath, { workerData: databasePath }),
    parseReply: (message) => StoreReply.safeParse(message).data ?? null,
  });

  async function loadHeads(): Promise<{ records: BoardRecord[]; unreadableBoardIds: string[] }> {
    const answer = await request({ kind: 'load-heads' });
    const records: BoardRecord[] = [];
    const unreadableBoardIds: string[] = [];
    for (const rows of answer.heads ?? []) {
      const record = recordOfRows(rows, elementTableOf());
      if (record) records.push(record);
      if (!record) unreadableBoardIds.push(rows.boardId);
    }
    return { records, unreadableBoardIds };
  }

  async function isEveryElementIndexed(elements: ElementTable): Promise<boolean> {
    try {
      await indexBoardInSlices(elements, ELEMENT_PAGE_SIZE, yieldToEventLoop);
      return true;
    } catch {
      return false;
    }
  }

  async function loadElements(head: BoardRecord, markStep?: (step: BoardOpenStep, fields: Record<string, number>) => void): Promise<BoardRecord | null> {
    const storedRows: StoredElementRow[] = [];
    const startedAt = performance.now();
    let pageCount = 0;
    let afterSlot = 0;
    let isLastPage = false;
    while (!isLastPage) {
      const page = await request({ kind: 'load-board', boardId: head.board.id, afterSlot, limit: ELEMENT_PAGE_SIZE });
      if (page.isDamaged) return null;
      const elementIds = page.elementIds ?? [];
      const elementKinds = page.elementKinds ?? [];
      const elementBodies = page.elementBodies ?? [];
      for (const [index, id] of elementIds.entries()) {
        const kind = elementKinds[index];
        const body = elementBodies[index];
        if (kind === undefined || body === undefined) return null;
        storedRows.push({ id, kind, body });
      }
      pageCount += 1;
      isLastPage = elementIds.length < ELEMENT_PAGE_SIZE || page.lastSlot === undefined;
      afterSlot = page.lastSlot ?? afterSlot;
    }
    const elements = elementTableOfStoredRows(storedRows);
    markStep?.('store pages read', { pages: pageCount, readMs: Math.round(performance.now() - startedAt) });
    if (elements.size > WHITEBOARD_LIMITS.elements) return null;
    if (!(await isEveryElementIndexed(elements))) return null;
    return recordOfRows(headRowsOf(head), elements);
  }

  return {
    loadHeads,
    loadElements,
    assetIds: async () => new Set((await request({ kind: 'asset-ids' })).assetIds ?? []),
    boardIds: async () => new Set((await request({ kind: 'board-ids' })).boardIds ?? []),
    elementWriters: async () => (await request({ kind: 'element-writers' })).elementWriters ?? [],
    save: async (before, after, staged = null) => { await request({ kind: 'write', deltas: [boardDeltaOf(before, after, staged)] }); },
    saveMany: async (records) => { await request({ kind: 'write', deltas: records.map((record) => boardDeltaOf(null, record)) }); },
    remove: async (boardId) => { await request({ kind: 'delete', boardId }); },
    setRects: async (boardId, rectsByElementId) => { await request({ kind: 'set-rects', boardId, rectsByElementId }); },
    queryRegion: async (boardId, region, limit) => (await request({ kind: 'query-region', boardId, region, limit })).elementIds ?? [],
    searchText: async (boardId, query, limit) => (await request({ kind: 'search-text', boardId, query, limit })).elementIds ?? [],
    close: stopWhenIdle,
  };
}

export { createBoardStore };
