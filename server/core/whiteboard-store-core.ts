import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Board as BoardSchema, BoxInput, Near as NearSchema, WHITEBOARD_LIMITS } from '../../shared/contracts/whiteboard.ts';
import { isCodeMapBoardTitle } from '../../shared/contracts/control/board-session-messages.ts';
import type { DiffBefore } from '../../shared/contracts/control/whiteboard-messages.ts';
import type { Board, BoardChange, BoardRecord, BoardSummary, BoxMedia, Element, Near, Op } from '../../shared/contracts/whiteboard.ts';
import { MARGIN as BOARD_MARGIN, isAsideBox, nearPosition, storedRectsOfBoxes } from '../../shared/whiteboard-layout-core.ts';
import { currentStoredBox } from '../../shared/whiteboard-stored-box.ts';
import type { Rect as BoardBounds, PlacedBox } from '../../shared/whiteboard-layout-core.ts';
import type { ApplyResult } from '../../shared/contracts/whiteboard-ops-core.ts';
import { CODEMAP_AUTHOR, CODEMAP_ID_PREFIXES, OPERATOR_AUTHOR, noteBoxTextOf } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { AgentNote } from '../../shared/contracts/hooks.ts';
import { isRecord } from '../../shared/coerce.ts';
import { dependencyWireId } from '../../shared/whiteboard-plan-core.ts';
import { boxIdsShowingFile, boxIdsTitled } from '../../shared/whiteboard-board-index.ts';
import { caseFoldedPathKey } from '../../shared/paths.ts';
import { gridOfRects, hasSlotTouching } from '../../shared/spatial-grid-core.ts';
import { SHOWN_BOX_ID_RE } from '../../shared/whiteboard-constants.ts';
import { drawnIconOf } from '../../shared/whiteboard-shapes.ts';

function elementWithMediaForImage(element: unknown): unknown {
  if (!isRecord(element) || !('image' in element)) return element;
  const { image, ...elementWithoutImage } = element;
  if (!isRecord(image)) return { ...elementWithoutImage, media: null };
  return { ...elementWithoutImage, media: { kind: 'image', mime: 'image/webp', hasPreview: false, ...image } };
}

function stepBoxForUnit(unit: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: 'box', id: unit.id, title: unit.title, lines: unit.lines ?? [], refs: unit.refs ?? [],
    step: { status: unit.status ?? 'planned' },
  };
}

function boxForPanel(element: unknown): unknown {
  if (!isRecord(element) || element.kind !== 'panel') return element;
  return { kind: 'box', id: element.id, title: element.title, lines: element.lines ?? [], order: element.order ?? 0, shape: 'panel' };
}

function withoutRetiredFields(element: unknown): unknown {
  if (!isRecord(element)) return element;
  if (element.kind === 'wire') {
    const { fromOutput: _fromOutput, back: _back, ...keptWire } = element;
    return keptWire;
  }
  if (element.kind !== 'frame') return element;
  const { loop: _loop, ...keptFrame } = element;
  return keptFrame;
}

function withoutRetiredLegend(legend: unknown): unknown {
  if (!Array.isArray(legend)) return legend;
  return legend.flatMap((entry) => {
    if (!isRecord(entry)) return [entry];
    if (entry.back === true) return [];
    const { back: _back, ...keptEntry } = entry;
    return [keptEntry];
  });
}

function currentElementsOf(elements: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(elements).map(([elementId, element]) => [elementId, isRecord(element) && element.kind === 'box' ? currentStoredBox(element) : element]));
}

function elementsWithStepBoxesForUnits(elements: Record<string, unknown>): Record<string, unknown> {
  const takenIds = new Set(Object.keys(elements));
  const upgraded: Record<string, unknown> = {};
  for (const [elementId, element] of Object.entries(elements)) {
    if (!isRecord(element) || element.kind !== 'unit') {
      upgraded[elementId] = element;
      continue;
    }
    upgraded[elementId] = stepBoxForUnit(element);
    const afterIds = Array.isArray(element.after) ? element.after.filter((afterId) => typeof afterId === 'string') : [];
    for (const afterId of afterIds) {
      const wireId = dependencyWireId(afterId, elementId, takenIds);
      takenIds.add(wireId);
      upgraded[wireId] = { kind: 'wire', id: wireId, from: afterId, to: elementId };
    }
  }
  return upgraded;
}

const UPGRADE_MARGIN = 40;
const UPGRADE_COLUMN_WIDTH = 220;
const UPGRADE_COLUMN_GAP = 90;
const UPGRADE_BOX_GAP = 30;

function idsOf(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => (isRecord(entry) && typeof entry.id === 'string' ? [entry.id] : []));
}

function isGridPlacedBox(element: unknown, columnId: string): element is Record<string, unknown> {
  return isRecord(element) && element.kind === 'box' && element.column === columnId && (element.at ?? null) === null && (element.near ?? null) === null;
}

function freePlacementByBoxId(board: Record<string, unknown>, elements: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const laneIds = idsOf(board.lanes);
  const laneRankOf = (box: Record<string, unknown>) => (typeof box.lane === 'string' ? laneIds.indexOf(box.lane) + 1 : 0);
  const orderOf = (box: Record<string, unknown>) => (typeof box.order === 'number' ? box.order : 0);
  const placementByBoxId = new Map<string, Record<string, unknown>>();
  let columnLeftEdge = UPGRADE_MARGIN;
  for (const columnId of idsOf(board.columns)) {
    const columnBoxes = Object.values(elements).filter((element) => isGridPlacedBox(element, columnId))
      .map((box, index) => ({ box, index }))
      .sort((left, right) => laneRankOf(left.box) - laneRankOf(right.box) || orderOf(left.box) - orderOf(right.box) || left.index - right.index)
      .map(({ box }) => box);
    columnBoxes.forEach((box, index) => {
      const boxAbove = columnBoxes[index - 1];
      placementByBoxId.set(String(box.id), boxAbove ? { near: { of: boxAbove.id, side: 'bottom', gap: UPGRADE_BOX_GAP } } : { at: { x: columnLeftEdge, y: UPGRADE_MARGIN } });
    });
    const widestBox = Math.max(UPGRADE_COLUMN_WIDTH, ...columnBoxes.map((box) => (typeof box.width === 'number' ? box.width : UPGRADE_COLUMN_WIDTH)));
    columnLeftEdge += widestBox + UPGRADE_COLUMN_GAP;
  }
  return placementByBoxId;
}

function withoutColumnAndLane(element: unknown, placementByBoxId: ReadonlyMap<string, Record<string, unknown>>): unknown {
  if (!isRecord(element)) return element;
  if (element.kind === 'wire' && element.tone === 'lane') return { ...element, tone: 'plain' };
  if (element.kind !== 'box') return element;
  const { column: _column, lane: _lane, ...freeBox } = element;
  return { ...freeBox, ...placementByBoxId.get(String(element.id)) };
}

function legendWithoutLaneTone(legend: unknown): unknown {
  if (!Array.isArray(legend)) return legend;
  return legend.map((entry) => (isRecord(entry) && entry.tone === 'lane' ? { ...entry, tone: 'plain' } : entry));
}

function freeCanvasBoard(board: Record<string, unknown>, elements: Record<string, unknown>): Record<string, unknown> {
  const placementByBoxId = freePlacementByBoxId(board, elements);
  const { columns: _columns, lanes: _lanes, ...freeBoard } = board;
  const freeElements = Object.fromEntries(Object.entries(elements).map(([elementId, element]) => [elementId, withoutColumnAndLane(element, placementByBoxId)]));
  return { ...freeBoard, ...('legend' in board ? { legend: legendWithoutLaneTone(board.legend) } : {}), elements: freeElements };
}

const PLACEHOLDER_PIN = Object.freeze({ x: 0, y: 0 });
const ELEMENT_ID_MAX_LENGTH = 40;
const UNANCHORED_PIN = Object.freeze({ x: UPGRADE_MARGIN, y: UPGRADE_MARGIN });

function hasNearKey(element: unknown): element is Record<string, unknown> {
  return isRecord(element) && element.kind === 'box' && 'near' in element;
}

function unpinnedNearById(elements: Record<string, unknown>): Map<string, Near> {
  const nearById = new Map<string, Near>();
  for (const [elementId, element] of Object.entries(elements)) {
    if (!hasNearKey(element) || (element.at ?? null) !== null) continue;
    const near = NearSchema.safeParse(element.near);
    if (near.success) nearById.set(elementId, near.data);
  }
  return nearById;
}

function elementsWithNearReplaced(elements: Record<string, unknown>, atOf: (boxId: string) => { x: number; y: number } | null): Record<string, unknown> {
  return Object.fromEntries(Object.entries(elements).map(([elementId, element]) => {
    if (!hasNearKey(element)) return [elementId, element];
    const { near, ...boxWithoutNear } = element;
    const at = atOf(elementId);
    return [elementId, at ? { ...boxWithoutNear, at } : boxWithoutNear];
  }));
}

function withoutStoredNotes(elements: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(elements).filter(([, element]) => !isRecord(element) || element.kind !== 'note'));
}

function pinnedNearBoxes(board: Record<string, unknown>, elements: Record<string, unknown>): Record<string, unknown> {
  if (!Object.values(elements).some(hasNearKey)) return elements;
  const nearById = unpinnedNearById(elements);
  const placeholderElements = elementsWithNearReplaced(elements, (boxId) => (nearById.has(boxId) ? PLACEHOLDER_PIN : null));
  const placeholderBoard = BoardSchema.safeParse({ ...board, elements: currentElementsOf(withoutStoredNotes(placeholderElements)) });
  if (!placeholderBoard.success) return elementsWithNearReplaced(elements, (boxId) => (nearById.has(boxId) ? UNANCHORED_PIN : null));
  const drawnRectById = storedRectsOfBoxes(placeholderBoard.data);
  const pinById = new Map<string, { x: number; y: number }>();
  const rectOf = (boxId: string, visitingIds: Set<string>): PlacedBox | null => {
    const drawnRect = drawnRectById.get(boxId);
    const near = nearById.get(boxId);
    if (!drawnRect || !near) return drawnRect ?? null;
    const settledPin = pinById.get(boxId);
    if (settledPin) return { ...drawnRect, ...settledPin };
    if (visitingIds.has(boxId)) return null;
    visitingIds.add(boxId);
    const target = placeholderBoard.data.elements.get(near.of);
    const targetRect = target?.kind === 'box' && !isAsideBox(target) ? rectOf(near.of, visitingIds) : null;
    const position = targetRect ? nearPosition(targetRect, near, drawnRect) : UNANCHORED_PIN;
    const pin = { x: Math.round(position.x), y: Math.round(position.y) };
    pinById.set(boxId, pin);
    return { ...drawnRect, ...pin };
  };
  for (const boxId of nearById.keys()) rectOf(boxId, new Set());
  return elementsWithNearReplaced(elements, (boxId) => (nearById.has(boxId) ? pinById.get(boxId) ?? UNANCHORED_PIN : null));
}

const NOTE_GAP_BESIDE_BOX = 24;
const NOTE_STACK_GAP = 10;
const UNPINNED_NOTE_GROUP = '';

type StoredNote = { id: string; on: string; text: string; ref: string | null; author: string; resolvedBy: string | null };

function storedNoteOf(element: unknown): StoredNote | null {
  if (!isRecord(element) || element.kind !== 'note' || typeof element.id !== 'string' || typeof element.on !== 'string' || typeof element.text !== 'string') return null;
  return {
    id: element.id,
    on: element.on,
    text: element.text,
    ref: typeof element.ref === 'string' ? element.ref : null,
    author: typeof element.author === 'string' ? element.author : '',
    resolvedBy: typeof element.resolvedBy === 'string' ? element.resolvedBy : null,
  };
}

function mutedLine(text: string): Record<string, unknown> {
  return { text: text.slice(0, WHITEBOARD_LIMITS.line), muted: true };
}

const BLANK_NOTE_TITLE = 'Note';

function noteBoxOf(note: StoredNote, at: { x: number; y: number }): Record<string, unknown> {
  const { title, lines } = noteBoxTextOf(note.text);
  const resolvedLines = note.resolvedBy ? [mutedLine(`resolved by ${note.resolvedBy}`)] : [];
  const textLines = lines.slice(0, WHITEBOARD_LIMITS.linesPerBox - resolvedLines.length).map((line) => ({ text: line }));
  const author = note.author.slice(0, WHITEBOARD_LIMITS.title) || null;
  return { kind: 'box', id: note.id, shape: 'note', title: title || BLANK_NOTE_TITLE, lines: [...textLines, ...resolvedLines], refs: note.ref ? [note.ref] : [], at, author };
}

function noteWireIdOf(note: StoredNote, takenIds: Set<string>): string {
  const candidates = [`${note.id}-to-${note.on}`, `${note.id}-wire`];
  const freeCandidate = candidates.find((candidate) => candidate.length <= ELEMENT_ID_MAX_LENGTH && !takenIds.has(candidate));
  if (freeCandidate) return freeCandidate;
  let suffix = 1;
  while (takenIds.has(`note-wire-${suffix}`)) suffix += 1;
  return `note-wire-${suffix}`;
}

function noteWireOf(wireId: string, note: StoredNote): Record<string, unknown> {
  return { kind: 'wire', id: wireId, from: note.id, to: note.on, dashed: true, tone: 'plain', label: null, fromSide: null, toSide: null };
}

function drawnRectsOf(board: Record<string, unknown>, elements: Record<string, unknown>): Map<string, PlacedBox> {
  const parsed = BoardSchema.safeParse({ ...board, elements: currentElementsOf(elements) });
  return parsed.success ? storedRectsOfBoxes(parsed.data) : new Map();
}

function boxesForNotes(board: Record<string, unknown>, elements: Record<string, unknown>): Record<string, unknown> {
  const notes = Object.values(elements).flatMap((element) => storedNoteOf(element) ?? []);
  if (notes.length === 0) return elements;
  const targetRectById = drawnRectsOf(board, withoutStoredNotes(elements));
  const placeholderElements = Object.fromEntries(Object.entries(elements).map(([elementId, element]) => {
    const note = storedNoteOf(element);
    return [elementId, note ? noteBoxOf(note, PLACEHOLDER_PIN) : element];
  }));
  const noteBoxRectById = drawnRectsOf(board, placeholderElements);
  const nextYByGroup = new Map<string, number>();
  const takenIds = new Set(Object.keys(elements));
  const upgraded = { ...placeholderElements };
  for (const note of notes) {
    const targetRect = targetRectById.get(note.on);
    const group = targetRect ? note.on : UNPINNED_NOTE_GROUP;
    const x = targetRect ? targetRect.x + targetRect.width + NOTE_GAP_BESIDE_BOX : UNANCHORED_PIN.x;
    const y = nextYByGroup.get(group) ?? (targetRect ? targetRect.y : UNANCHORED_PIN.y);
    const noteHeight = noteBoxRectById.get(note.id)?.height ?? 0;
    nextYByGroup.set(group, y + noteHeight + NOTE_STACK_GAP);
    upgraded[note.id] = noteBoxOf(note, { x: Math.round(x), y: Math.round(y) });
    if (!targetRect) continue;
    const wireId = noteWireIdOf(note, takenIds);
    takenIds.add(wireId);
    upgraded[wireId] = noteWireOf(wireId, note);
  }
  return upgraded;
}

function upgradedBoardRecord(raw: unknown): unknown {
  const board = isRecord(raw) ? raw.board : null;
  if (!isRecord(raw) || !isRecord(board) || !isRecord(board.elements)) return raw;
  const elements = Object.fromEntries(Object.entries(elementsWithStepBoxesForUnits(board.elements)).map(([elementId, element]) => [elementId, withoutRetiredFields(boxForPanel(elementWithMediaForImage(element)))]));
  const freeBoard = freeCanvasBoard('legend' in board ? { ...board, legend: withoutRetiredLegend(board.legend) } : board, elements);
  if (!isRecord(freeBoard.elements)) return { ...raw, board: freeBoard };
  const pinnedElements = pinnedNearBoxes(freeBoard, freeBoard.elements);
  return { ...raw, board: { ...freeBoard, elements: currentElementsOf(boxesForNotes(freeBoard, pinnedElements)) } };
}

function neverReadCursorAt(version: number): number {
  return -version - 1;
}

function hasReadSinceConnecting(cursor: number): boolean {
  return cursor >= 0;
}

function readVersionOf(cursor: number): number {
  return hasReadSinceConnecting(cursor) ? cursor : -cursor - 1;
}

function lowestCursor(record: BoardRecord): number {
  const cursors = Object.values(record.cursorBySessionId).map(readVersionOf);
  return cursors.length === 0 ? record.board.version : Math.min(...cursors);
}

const BOARD_TARGET = '';
const DROPPED_CHANGES_AUTHOR_ID = 'board-log';

function newestChangePerTarget(changes: readonly BoardChange[]): Map<string, BoardChange> {
  return new Map(changes.map((change) => [change.elementId ?? BOARD_TARGET, change]));
}

function compactedLog(record: BoardRecord, unread: readonly BoardChange[]): BoardChange[] {
  const readVersionBySessionId = Object.entries(record.cursorBySessionId).map(([sessionId, cursor]) => ({ sessionId, readVersion: readVersionOf(cursor) }));
  const isUnreadByAnotherSession = (change: BoardChange) => readVersionBySessionId.some(({ sessionId, readVersion }) => sessionId !== change.author && readVersion < change.version);
  const targetAndAuthorOf = (change: BoardChange) => JSON.stringify([change.elementId, change.author]);
  const newestByTargetAndAuthor = new Map(unread.map((change) => [targetAndAuthorOf(change), change]));
  return unread.filter((change) => newestByTargetAndAuthor.get(targetAndAuthorOf(change)) === change && isUnreadByAnotherSession(change));
}

function pruneLog(record: BoardRecord): BoardRecord {
  const oldestUnread = lowestCursor(record);
  const unread = record.log.filter((change) => change.version > oldestUnread);
  if (unread.length <= WHITEBOARD_LIMITS.logEntries) return { ...record, log: unread };
  const compacted = compactedLog(record, unread);
  const kept = unread.length <= 2 * compacted.length ? unread : compacted;
  if (kept.length <= WHITEBOARD_LIMITS.logEntries) return { ...record, log: kept };
  return withLogCapped(record, kept);
}

function withLogCapped(record: BoardRecord, kept: readonly BoardChange[]): BoardRecord {
  const changes = kept.filter((change) => change.author !== DROPPED_CHANGES_AUTHOR_ID);
  const firstKeptIndex = changes.length - (WHITEBOARD_LIMITS.logEntries - 1);
  const dropped = changes.slice(0, firstKeptIndex);
  const droppedMarker: BoardChange = { version: dropped.at(-1)?.version ?? record.board.version, author: DROPPED_CHANGES_AUTHOR_ID, elementId: null, summary: 'older changes were dropped, so read the whole board' };
  const hasMissedDroppedChange = (sessionId: string, readVersion: number) => dropped.some((change) => change.version > readVersion && change.author !== sessionId && change.forSessionId !== sessionId);
  const cursorBySessionId = Object.fromEntries(Object.entries(record.cursorBySessionId).map(([sessionId, cursor]) => [sessionId, hasMissedDroppedChange(sessionId, readVersionOf(cursor)) ? neverReadCursorAt(readVersionOf(cursor)) : cursor]));
  return { ...record, log: [droppedMarker, ...changes.slice(firstKeptIndex)], cursorBySessionId };
}

function hasMissedDroppedChanges(record: BoardRecord, cursor: number): boolean {
  if (hasReadSinceConnecting(cursor)) return false;
  return record.log.some((change) => change.author === DROPPED_CHANGES_AUTHOR_ID && change.version > readVersionOf(cursor));
}

function isLoggedChange(change: BoardChange): boolean {
  return change.author !== CODEMAP_AUTHOR.id || (change.elementId?.startsWith(CODEMAP_ID_PREFIXES.steps) ?? false);
}

function recordPut(record: BoardRecord, result: Pick<Extract<ApplyResult, { ok: true }>, 'board' | 'changes'>): BoardRecord {
  return pruneLog({ ...record, board: result.board, log: [...record.log, ...result.changes.filter(isLoggedChange)] });
}

function connectSession(record: BoardRecord, sessionId: string): BoardRecord {
  if (sessionId in record.cursorBySessionId) return record;
  return { ...record, cursorBySessionId: { ...record.cursorBySessionId, [sessionId]: neverReadCursorAt(record.board.version) } };
}

function disconnectSession(record: BoardRecord, sessionId: string): BoardRecord {
  const { [sessionId]: _dropped, ...remaining } = record.cursorBySessionId;
  return pruneLog({ ...record, cursorBySessionId: remaining });
}

function unreadChangesFor(record: BoardRecord, sessionId: string): BoardChange[] {
  const cursor = record.cursorBySessionId[sessionId];
  if (cursor === undefined) return [];
  const readVersion = readVersionOf(cursor);
  return record.log.filter((change) => change.version > readVersion && change.author !== sessionId && change.forSessionId !== sessionId);
}

function unreadOperatorEditCountFor(record: BoardRecord, sessionId: string): number {
  const operatorChanges = unreadChangesFor(record, sessionId).filter((change) => change.author === OPERATOR_AUTHOR.id);
  const changedElementIds = new Set(operatorChanges.flatMap((change) => (change.elementId === null ? [] : [change.elementId])));
  return changedElementIds.size + operatorChanges.filter((change) => change.elementId === null).length;
}

function changesForReader(record: BoardRecord, sessionId: string): BoardChange[] {
  const unread = unreadChangesFor(record, sessionId);
  const newestByTarget = newestChangePerTarget(unread);
  const summariesByElementId = new Map<string, Set<string>>();
  for (const change of unread) {
    if (change.elementId === null) continue;
    summariesByElementId.set(change.elementId, (summariesByElementId.get(change.elementId) ?? new Set<string>()).add(change.summary));
  }
  return unread.flatMap((change) => {
    if (change.elementId === null) return [change];
    if (newestByTarget.get(change.elementId) !== change) return [];
    return [{ ...change, summary: [...(summariesByElementId.get(change.elementId) ?? [])].join('; ') }];
  });
}

const READ_FIRST_TEXT = 'read it with whiteboard get, then put again';

function unreadChangeRefusalOf(record: BoardRecord, readerId: string, afterById: ReadonlyMap<string, Element | null>): string | null {
  const changedIds = new Set(afterById.keys());
  const [firstExistingId] = [...changedIds].filter((elementId) => record.board.elements.get(elementId) !== undefined);
  const cursor = record.cursorBySessionId[readerId];
  if (firstExistingId !== undefined && cursor === undefined) return `this session is not connected to board "${record.board.title}", so its changes to ${firstExistingId} cannot be checked; run whiteboard connect, then ${READ_FIRST_TEXT}`;
  if (cursor === undefined) return null;
  if (firstExistingId !== undefined && !hasReadSinceConnecting(cursor)) return `this session has not read board "${record.board.title}" since it connected, so it cannot change ${firstExistingId}; ${READ_FIRST_TEXT}`;
  const readVersion = readVersionOf(cursor);
  const unread = record.log.find((change) => change.version > readVersion && change.author !== readerId && change.elementId !== null && changedIds.has(change.elementId));
  if (!unread) return null;
  return `${unread.elementId} changed since this session last read the board (${unread.summary}); ${READ_FIRST_TEXT}`;
}

function shownCardUpdateRefusalOf(record: BoardRecord, readerId: string, boxId: string): string | null {
  const card = record.board.elements.get(boxId);
  const isOwnCard = card?.kind === 'box' && card.media?.source?.from === 'file' && card.media.source.sessionId === readerId;
  const cursor = record.cursorBySessionId[readerId];
  if (!isOwnCard || cursor === undefined || hasMissedDroppedChanges(record, cursor)) return unreadChangeRefusalOf(record, readerId, new Map([[boxId, card ?? null]]));
  const readVersion = readVersionOf(cursor);
  const unread = record.log.find((change) => change.version > readVersion && change.author !== readerId && change.elementId === boxId);
  if (!unread) return null;
  return `${boxId} changed since this session last read the board (${unread.summary}); ${READ_FIRST_TEXT}`;
}

function changedSinceRefusalOf(record: BoardRecord, expected: DiffBefore, afterById: ReadonlyMap<string, Element | null>): string | null {
  const changedFieldName = Object.entries(expected.fields).find(([fieldName, value]) => !isDeepStrictEqual(record.board[fieldName as keyof DiffBefore['fields']], value))?.[0];
  if (changedFieldName !== undefined) return `the board ${changedFieldName} changed since that edit`;
  const isUnchanged = (elementId: string, element: Element | null) => isDeepStrictEqual(record.board.elements.get(elementId) ?? null, element);
  const changedId = Object.keys(expected.elements).find((elementId) => !isUnchanged(elementId, expected.elements[elementId] ?? null));
  if (changedId !== undefined) return `${changedId} changed since that edit`;
  const unrecordedId = [...afterById].find(([elementId, element]) => !Object.hasOwn(expected.elements, elementId) && !isUnchanged(elementId, element))?.[0];
  if (unrecordedId !== undefined) return `${unrecordedId} was added or changed since that edit`;
  return null;
}

function markRead(record: BoardRecord, sessionId: string): BoardRecord {
  const cursor = record.cursorBySessionId[sessionId];
  if (cursor === undefined || (hasReadSinceConnecting(cursor) && cursor >= record.board.version)) return record;
  return pruneLog({ ...record, cursorBySessionId: { ...record.cursorBySessionId, [sessionId]: record.board.version } });
}

const ARCHIVE_AFTER_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

function isBoardArchived(record: BoardRecord, nowMs: number): boolean {
  if (record.board.archivedAt !== null) return true;
  return Object.keys(record.cursorBySessionId).length === 0 && nowMs - record.board.updatedAt > ARCHIVE_AFTER_IDLE_MS;
}

function extraProjectBoardIdsToArchive(records: Iterable<BoardRecord>, nowMs: number): string[] {
  const activeByProjectKey = new Map<string, BoardRecord[]>();
  for (const record of records) {
    if (record.board.project === null || record.board.link !== null || isCodeMapBoardTitle(record.board.title) || isBoardArchived(record, nowMs)) continue;
    const key = caseFoldedPathKey(path.resolve(record.board.project));
    const group = activeByProjectKey.get(key) ?? [];
    group.push(record);
    activeByProjectKey.set(key, group);
  }
  const extraIds: string[] = [];
  for (const group of activeByProjectKey.values()) {
    if (group.length <= 1) continue;
    group.sort((left, right) => right.board.updatedAt - left.board.updatedAt || right.board.createdAt - left.board.createdAt || left.board.id.localeCompare(right.board.id));
    for (const extra of group.slice(1)) extraIds.push(extra.board.id);
  }
  return extraIds;
}

function isSameProject(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return false;
  return caseFoldedPathKey(path.resolve(left)) === caseFoldedPathKey(path.resolve(right));
}

function isFiledFor(record: BoardRecord, callerProject: string): boolean {
  return record.board.project === null || isCodeMapBoardTitle(record.board.title) || isSameProject(record.board.project, callerProject);
}

function isListedFor(record: BoardRecord, callerProject: string, nowMs: number): boolean {
  return isFiledFor(record, callerProject) && !isBoardArchived(record, nowMs);
}

function summarizeBoard(record: BoardRecord, nowMs: number, link: BoardSummary['link']): BoardSummary {
  const { id, title, version, updatedAt, project } = record.board;
  const sessionIds = Object.keys(record.cursorBySessionId);
  const queuedBySessionId = Object.fromEntries(sessionIds.map((sessionId) => [sessionId, unreadOperatorEditCountFor(record, sessionId)]));
  return { id, title, version, updatedAt, project, isArchived: isBoardArchived(record, nowMs), connectedSessionIds: sessionIds, queuedBySessionId, link };
}

interface BoardNotice {
  text: string;
  announced: { boardId: string; version: number }[];
}

function boardNoticeLineFor({ title, id }: Pick<Board, 'title' | 'id'>): string {
  return `Board "${title}" (${id}) changed since your last read. Read it with whiteboard get ${id} before you change it.`;
}

const BOARD_CONTEXT_NOTE: AgentNote = {
  name: 'Board changes',
  carriedBy: 'UserPromptSubmit',
  firesWhen: 'a board the session is connected to has a change it was not yet told about',
  text: boardNoticeLineFor({ title: '<title>', id: '<board id>' }),
  isTemplate: true,
};

function attachedBoardNoticeLineFor({ title, id }: Pick<Board, 'title' | 'id'>): string {
  return `The operator opened board "${title}" (${id}) beside this session. When this work needs a diagram or plan, draw it there with whiteboard get ${id} and whiteboard put rather than whiteboard new.`;
}

const ATTACHED_BOARD_NOTE: AgentNote = {
  name: 'Board beside the session',
  carriedBy: 'UserPromptSubmit',
  firesWhen: 'the operator opened a board beside the session that it was not yet told about',
  text: attachedBoardNoticeLineFor({ title: '<title>', id: '<board id>' }),
  isTemplate: true,
};

function boardNoticeFor(records: readonly BoardRecord[], sessionId: string, announcedVersionByBoardId: ReadonlyMap<string, number>): BoardNotice | null {
  const announced = records.flatMap((record) => {
    const newestUnreadVersion = changesForReader(record, sessionId).at(-1)?.version;
    if (newestUnreadVersion === undefined || newestUnreadVersion <= (announcedVersionByBoardId.get(record.board.id) ?? -1)) return [];
    return [{ boardId: record.board.id, version: newestUnreadVersion, line: boardNoticeLineFor(record.board) }];
  });
  if (announced.length === 0) return null;
  return { text: announced.map((entry) => entry.line).join('\n'), announced: announced.map(({ boardId, version }) => ({ boardId, version })) };
}

const PROJECT_BOARDS_NOTICE_LIMIT = 5;

function isOwnBoard(record: BoardRecord, sessionId: string): boolean {
  return record.createdBy === sessionId || isConnectedTo(record, sessionId);
}

function projectBoardsNoticeFor(records: Iterable<BoardRecord>, caller: { sessionId: string; project: string }, nowMs: number): string | null {
  const newestBoards: Board[] = [];
  for (const record of records) {
    const isVisibleToProject = isSameProject(record.board.project, caller.project) || isCodeMapBoardTitle(record.board.title);
    if (!isVisibleToProject || isBoardArchived(record, nowMs) || isOwnBoard(record, caller.sessionId)) continue;
    newestBoards.push(record.board);
    newestBoards.sort((left, right) => right.updatedAt - left.updatedAt);
    newestBoards.length = Math.min(newestBoards.length, PROJECT_BOARDS_NOTICE_LIMIT);
  }
  if (newestBoards.length === 0) return null;
  const named = newestBoards.map((board) => `"${board.title}" (${board.id})`).join(', ');
  return `This project has whiteboards from other sessions, newest first: ${named}. Read one with whiteboard get <id>, or connect to follow its changes.`;
}

function resolveBoardRef(boards: readonly Board[], ref: string): Board | { error: string } {
  const byId = boards.find((board) => board.id === ref);
  if (byId) return byId;
  const wantedTitle = ref.trim().toLowerCase();
  const byTitle = boards.filter((board) => board.title.toLowerCase() === wantedTitle);
  if (byTitle.length === 1 && byTitle[0]) return byTitle[0];
  if (byTitle.length > 1) return { error: `${byTitle.length} boards are titled "${ref}", so name it by id: ${byTitle.map((board) => board.id).join(', ')}` };
  return { error: `no board is called ${ref}: whiteboard list names the boards, and whiteboard new creates one` };
}

const SHOWN_BOX_WIDTH = 480;
const SHOWN_BOX_GAP = 60;
const EMPTY_BOARD_ORIGIN = { x: 40, y: 40 };

function isConnectedTo(record: BoardRecord, sessionId: string): boolean {
  return sessionId in record.cursorBySessionId;
}

function newestBoardId(records: readonly BoardRecord[], timeOf: (record: BoardRecord) => number): string | null {
  const newest = records.reduce<BoardRecord | null>((best, record) => (best === null || timeOf(record) > timeOf(best) ? record : best), null);
  return newest?.board.id ?? null;
}

function pickShowBoardId(records: readonly BoardRecord[], sessionId: string): string | null {
  const connectedRecords = records.filter((record) => isConnectedTo(record, sessionId));
  const createdBySession = connectedRecords.filter((record) => record.createdBy === sessionId);
  return newestBoardId(createdBySession, (record) => record.board.createdAt) ?? newestBoardId(connectedRecords, (record) => record.board.updatedAt);
}

function projectBoardIdsInJoinOrder(records: Iterable<BoardRecord>, project: string, nowMs: number): string[] {
  const joinable = [...records].filter((record) => isSameProject(record.board.project, project) && record.board.link === null && !isCodeMapBoardTitle(record.board.title) && !isBoardArchived(record, nowMs));
  const isInUse = (record: BoardRecord) => Object.keys(record.cursorBySessionId).length > 0;
  const inUse = joinable.filter(isInUse).sort((left, right) => left.board.createdAt - right.board.createdAt);
  const idle = joinable.filter((record) => !isInUse(record)).sort((left, right) => right.board.updatedAt - left.board.updatedAt);
  return [...inUse, ...idle].map((record) => record.board.id);
}

function shownBoxNumbers(board: Board): number[] {
  return [...board.elements.keys()].flatMap((elementId) => {
    const shownNumber = SHOWN_BOX_ID_RE.exec(elementId)?.[1];
    return shownNumber ? [Number(shownNumber)] : [];
  });
}

interface ShownCard {
  media: BoxMedia;
  title: string;
  caption: string | null;
  near: Near | null;
}

type ShownBoxOp = { ok: true; op: Op; frameOp: Op | null; boxId: string; isUpdate: boolean } | { ok: false; error: string };

interface CardOwner {
  id: string;
  name: string;
}

const VISUAL_MEDIA_KINDS: ReadonlySet<BoxMedia['kind']> = new Set(['page', 'image', 'video']);

type ShownCardFields = { title: string; lines: { text: string }[] | null; media: BoxMedia; look: { borderless?: true; textSize?: 'S' }; isTitleKeptOnReshow: boolean };

function shownCardFields(card: ShownCard): ShownCardFields {
  const caption = card.caption?.slice(0, WHITEBOARD_LIMITS.line) ?? null;
  const media = { ...card.media, alt: caption ?? card.title.slice(0, WHITEBOARD_LIMITS.line) };
  if (VISUAL_MEDIA_KINDS.has(card.media.kind)) return { title: (caption ?? card.title).slice(0, WHITEBOARD_LIMITS.title), lines: null, media, look: { borderless: true, textSize: 'S' }, isTitleKeptOnReshow: caption === null };
  return { title: card.title.slice(0, WHITEBOARD_LIMITS.title), lines: caption === null ? null : [{ text: caption }], media, look: {}, isTitleKeptOnReshow: false };
}

function showingSessionIdOf(element: Element | undefined): string | null {
  return element?.kind === 'box' && element.media?.source?.from === 'file' ? element.media.source.sessionId : null;
}

function isFamilyCard(element: Element | undefined, isFamily: (sessionId: string) => boolean): boolean {
  const showingSessionId = showingSessionIdOf(element);
  return showingSessionId !== null && isFamily(showingSessionId);
}

function familyBoxShowingSameFile(board: Board, card: ShownCard, ownerId: string, isFamily: (sessionId: string) => boolean): string | null {
  const source = card.media.source;
  if (source?.from !== 'file') return null;
  const familyBoxIds = boxIdsShowingFile(board.elements, source.path).filter((boxId) => isFamilyCard(board.elements.get(boxId), isFamily));
  return familyBoxIds.find((boxId) => showingSessionIdOf(board.elements.get(boxId)) === ownerId) ?? familyBoxIds[0] ?? null;
}

interface ShowPlacementContext {
  contentBounds: BoardBounds;
  pinnedOffsetY: number;
  operatorView: BoardBounds | null;
  boxesInView: readonly BoardBounds[];
  ownCard: { rect: BoardBounds; boxesNear: readonly BoardBounds[] } | null;
  ownAreaOrigin: { x: number; y: number } | null;
  isFamily: (sessionId: string) => boolean;
}

const SHOWN_CARD_CHROME_HEIGHT = 80;
const SHARED_EDGE_INSET = 1;

function shownCardHeight(media: BoxMedia): number {
  return Math.round((SHOWN_BOX_WIDTH * media.height) / media.width) + SHOWN_CARD_CHROME_HEIGHT;
}

function anchoredSpotsOf(view: BoardBounds, boxesInView: readonly BoardBounds[], cardHeight: number): { x: number; y: number }[] {
  const viewCorner = { x: view.x + SHOWN_BOX_GAP, y: view.y + SHOWN_BOX_GAP };
  const boxesInReadingOrder = [...boxesInView].sort((left, right) => left.y - right.y || left.x - right.x);
  const besideBoxes = boxesInReadingOrder.flatMap((box) => [
    { x: box.x + box.width + SHOWN_BOX_GAP, y: box.y },
    { x: box.x, y: box.y + box.height + SHOWN_BOX_GAP },
    { x: box.x - SHOWN_BOX_GAP - SHOWN_BOX_WIDTH, y: box.y },
    { x: box.x, y: box.y - SHOWN_BOX_GAP - cardHeight },
  ]);
  return [...besideBoxes, viewCorner];
}

function firstFreeSpot(spots: readonly { x: number; y: number }[], boxes: readonly BoardBounds[], cardHeight: number, fits: (spot: { x: number; y: number }) => boolean): { x: number; y: number } | null {
  const paddedBoxes = boxes.map((box) => ({ x: box.x - SHOWN_BOX_GAP, y: box.y - SHOWN_BOX_GAP, width: box.width + 2 * SHOWN_BOX_GAP, height: box.height + 2 * SHOWN_BOX_GAP }));
  const occupied = gridOfRects(paddedBoxes, SHOWN_BOX_WIDTH);
  const freeSpot = spots
    .map((spot) => ({ x: Math.round(spot.x), y: Math.round(spot.y) }))
    .find((spot) => fits(spot) && !hasSlotTouching(occupied, { x: spot.x + SHARED_EDGE_INSET, y: spot.y + SHARED_EDGE_INSET, width: SHOWN_BOX_WIDTH - 2 * SHARED_EDGE_INSET, height: cardHeight - 2 * SHARED_EDGE_INSET }));
  return freeSpot ?? null;
}

function freeSpotIn(view: BoardBounds, boxesInView: readonly BoardBounds[], cardHeight: number): { x: number; y: number } | null {
  const fitsView = (spot: { x: number; y: number }) => spot.x >= view.x && spot.y >= view.y && spot.x + SHOWN_BOX_WIDTH <= view.x + view.width && spot.y + cardHeight <= view.y + view.height;
  return firstFreeSpot(anchoredSpotsOf(view, boxesInView, cardHeight), boxesInView, cardHeight, fitsView);
}

function freeSpotBesideOwnCard(ownCard: NonNullable<ShowPlacementContext['ownCard']>, cardHeight: number): { x: number; y: number } | null {
  const { rect } = ownCard;
  const besideOwnCard = [
    { x: rect.x, y: rect.y + rect.height + SHOWN_BOX_GAP },
    { x: rect.x + rect.width + SHOWN_BOX_GAP, y: rect.y },
  ];
  return firstFreeSpot(besideOwnCard, ownCard.boxesNear, cardHeight, () => true);
}

function storedLeftOf(element: Element | undefined): number | null {
  if (element?.kind !== 'box' || typeof element.place !== 'object') return null;
  return element.place.at.x;
}

function drawnShownCardPoint(context: ShowPlacementContext, media: BoxMedia, newestShownLeft: number | null): { x: number; y: number } {
  const isInOwnArea = context.ownAreaOrigin !== null;
  if (context.ownAreaOrigin && !context.ownCard) return context.ownAreaOrigin;
  const inView = !isInOwnArea && context.operatorView ? freeSpotIn(context.operatorView, context.boxesInView, shownCardHeight(media)) : null;
  if (inView) return inView;
  const besideOwnCard = context.ownCard ? freeSpotBesideOwnCard(context.ownCard, shownCardHeight(media)) : null;
  if (besideOwnCard) return besideOwnCard;
  if (context.ownAreaOrigin) return context.ownAreaOrigin;
  const { contentBounds } = context;
  return { x: newestShownLeft ?? contentBounds.x + BOARD_MARGIN, y: contentBounds.y + contentBounds.height + SHOWN_BOX_GAP };
}

function newShownCardPoint(board: Board, context: ShowPlacementContext, media: BoxMedia, lastShownNumber: number): { x: number; y: number } {
  if (board.elements.size === 0 && !context.ownAreaOrigin) return EMPTY_BOARD_ORIGIN;
  const drawnPoint = drawnShownCardPoint(context, media, storedLeftOf(board.elements.get(`shown-${lastShownNumber}`)));
  return { x: drawnPoint.x, y: drawnPoint.y - context.pinnedOffsetY };
}

function serverCardPoint(board: Board, context: Omit<ShowPlacementContext, 'ownAreaOrigin' | 'isFamily'>, cardHeight: number): { x: number; y: number } {
  if (board.elements.size === 0) return EMPTY_BOARD_ORIGIN;
  const besideAnchor = context.ownCard ? freeSpotBesideOwnCard(context.ownCard, cardHeight) : null;
  const inView = besideAnchor ?? (context.operatorView ? freeSpotIn(context.operatorView, context.boxesInView, cardHeight) : null);
  const { contentBounds } = context;
  const drawnPoint = inView ?? { x: contentBounds.x + BOARD_MARGIN, y: contentBounds.y + contentBounds.height + SHOWN_BOX_GAP };
  return { x: drawnPoint.x, y: drawnPoint.y - context.pinnedOffsetY };
}

function shownNumberOf(elementId: string): number {
  return Number(SHOWN_BOX_ID_RE.exec(elementId)?.[1] ?? 0);
}

function ownShownCardIdsOf(board: Board, sessionId: string): string[] {
  const ownIds = [...board.elements.values()].flatMap((element) => (element.kind === 'box' && SHOWN_BOX_ID_RE.test(element.id) && element.media?.source?.from === 'file' && element.media.source.sessionId === sessionId ? [element.id] : []));
  return ownIds.sort((left, right) => shownNumberOf(left) - shownNumberOf(right));
}

function sessionFrameIdOf(sessionId: string): string {
  return `shown-by-${sessionId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
}

function sessionFrameOp(board: Board, owner: CardOwner, newBoxId: string): Op | null {
  const frameId = sessionFrameIdOf(owner.id);
  const existingFrame = board.elements.get(frameId);
  if (existingFrame?.kind === 'frame') return existingFrame.collapsed ? null : { op: 'set', id: frameId, fields: { contains: [...existingFrame.contains, newBoxId] } };
  const framedElsewhere = new Set([...board.elements.values()].flatMap((element) => (element.kind === 'frame' && element.id !== frameId ? element.contains : [])));
  const contains = [...ownShownCardIdsOf(board, owner.id), newBoxId].filter((boxId) => !framedElsewhere.has(boxId));
  if (contains.length < 2) return null;
  const title = owner.name.trim().slice(0, WHITEBOARD_LIMITS.title) || 'Shown cards';
  return { op: 'add', element: { kind: 'frame', id: frameId, title, contains, collapsed: false } };
}

function shownBoxOp(board: Board, context: ShowPlacementContext, card: ShownCard, owner: CardOwner): ShownBoxOp {
  const sameFileBoxId = familyBoxShowingSameFile(board, card, owner.id, context.isFamily);
  if (sameFileBoxId !== null) {
    const { title, lines, media, isTitleKeptOnReshow } = shownCardFields(card);
    const nearFields = card.near === null ? {} : { place: { near: card.near } };
    const fields = { media, ...(isTitleKeptOnReshow ? {} : { title }), ...(lines === null ? {} : { lines }), ...nearFields };
    return { ok: true, op: { op: 'set', id: sameFileBoxId, fields }, frameOp: null, boxId: sameFileBoxId, isUpdate: true };
  }
  const lastShownNumber = Math.max(0, ...shownBoxNumbers(board));
  const boxId = `shown-${lastShownNumber + 1}`;
  const { title, lines, media, look } = shownCardFields(card);
  const placement = card.near === null ? { at: newShownCardPoint(board, context, media, lastShownNumber) } : { near: card.near };
  const box = BoxInput.safeParse({
    kind: 'box',
    id: boxId,
    title,
    lines: lines ?? [],
    ...look,
    media,
    width: SHOWN_BOX_WIDTH,
    place: placement,
  });
  if (!box.success) return { ok: false, error: `box ${boxId} could not be built: ${box.error.issues[0]?.message ?? 'invalid box'}` };
  return { ok: true, op: { op: 'add', element: box.data }, frameOp: sessionFrameOp(board, owner, boxId), boxId, isUpdate: false };
}

const CARD_WORD_LIMIT = 24;
const ALL_WORDS_BOX_COUNT = 3;

function addedBoxesOf(ops: readonly Op[]): BoxInput[] {
  return ops.flatMap((op) => (op.op === 'add' && op.element.kind === 'box' ? [op.element] : []));
}

function fileSourcePathOf(element: Element | null | undefined): string | null {
  if (element?.kind !== 'box' || element.media?.source?.from !== 'file') return null;
  return element.media.source.path;
}

function stagedBoxIdsByFile(afterById: ReadonlyMap<string, Element | null>): Map<string, string[]> {
  const boxIdsByFile = new Map<string, string[]>();
  for (const [boxId, element] of afterById) {
    const sourcePath = fileSourcePathOf(element);
    if (sourcePath !== null) boxIdsByFile.set(sourcePath, [...boxIdsByFile.get(sourcePath) ?? [], boxId]);
  }
  return boxIdsByFile;
}

function duplicateSourceRefusalOf(boardBefore: Board, afterById: ReadonlyMap<string, Element | null>, isFamily: (sessionId: string) => boolean): string | null {
  const stagedShowing = stagedBoxIdsByFile(afterById);
  for (const [boxId, element] of afterById) {
    const sourcePath = fileSourcePathOf(element);
    if (sourcePath === null || sourcePath === fileSourcePathOf(boardBefore.elements.get(boxId))) continue;
    const unchangedShowing = boxIdsShowingFile(boardBefore.elements, sourcePath).filter((otherBoxId) => !afterById.has(otherBoxId) && isFamilyCard(boardBefore.elements.get(otherBoxId), isFamily));
    const sameFileBoxId = [...unchangedShowing, ...stagedShowing.get(sourcePath) ?? []].find((otherBoxId) => otherBoxId !== boxId);
    if (sameFileBoxId === undefined) continue;
    return `box ${boxId} shows ${path.basename(sourcePath)}, which box ${sameFileBoxId} already shows; set the media of ${sameFileBoxId} or show the file again to update that card instead of adding a second one`;
  }
  return null;
}

function likeTitledWarnings(boardAfter: Board, addedBoxes: readonly BoxInput[]): string[] {
  return addedBoxes.flatMap((box) => {
    const likeTitledBoxId = boxIdsTitled(boardAfter.elements, box.title).find((boxId) => boxId !== box.id);
    if (likeTitledBoxId === undefined) return [];
    return [`box ${box.id} repeats the title of box ${likeTitledBoxId}; to revise ${likeTitledBoxId}, set its fields, or remove the older one so the operator is not left with two`];
  });
}

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

function wordCountOf(text: string): number {
  let words = 0;
  for (const segment of wordSegmenter.segment(text)) if (segment.isWordLike) words += 1;
  return words;
}

function cardWordsOf(box: BoxInput): number {
  return wordCountOf(box.title) + box.lines.reduce((total, line) => total + wordCountOf(line.text) + wordCountOf(line.key ?? ''), 0);
}

function isTextUnchanged(box: BoxInput, before: Element | null | undefined): boolean {
  if (before?.kind !== 'box' || before.step !== null || before.media !== null) return false;
  return before.title === box.title && JSON.stringify(before.lines) === JSON.stringify(box.lines);
}

function wordyCardRefusalOf(boardBefore: Board, afterById: ReadonlyMap<string, Element | null>): string | null {
  for (const [boxId, element] of afterById) {
    if (element?.kind !== 'box' || element.step !== null || element.media !== null) continue;
    if (isTextUnchanged(element, boardBefore.elements.get(boxId))) continue;
    const words = cardWordsOf(element);
    if (words <= CARD_WORD_LIMIT) continue;
    return `box ${boxId} holds ${words} words; a card holds one idea in ${CARD_WORD_LIMIT} words or fewer with an icon, so split it into cards wired together with short labels, or draw it as a table or an HTML page with show`;
  }
  return null;
}

function agentPutRefusalOf(boardBefore: Board, afterById: ReadonlyMap<string, Element | null>, isFamily: (sessionId: string) => boolean): string | null {
  return duplicateSourceRefusalOf(boardBefore, afterById, isFamily) ?? wordyCardRefusalOf(boardBefore, afterById);
}

function isPictorial(box: BoxInput): boolean {
  return drawnIconOf(box) !== null || box.media !== null || box.shape !== 'box';
}

function allWordsWarnings(ops: readonly Op[], addedBoxes: readonly BoxInput[]): string[] {
  if (addedBoxes.length < ALL_WORDS_BOX_COUNT) return [];
  const addsWire = ops.some((op) => op.op === 'add' && op.element.kind === 'wire');
  if (addsWire || addedBoxes.some(isPictorial)) return [];
  return [`this put adds ${addedBoxes.length} boxes of words with no icon, picture, shape or wire; wire them to show how they relate, give them icons, or show a picture of the thing they describe`];
}

function habitWarningsOf(boardAfter: Board, ops: readonly Op[]): string[] {
  const addedBoxes = addedBoxesOf(ops);
  return [...likeTitledWarnings(boardAfter, addedBoxes), ...allWordsWarnings(ops, addedBoxes)];
}

export { agentPutRefusalOf, EMPTY_BOARD_ORIGIN, extraProjectBoardIdsToArchive, habitWarningsOf, ownShownCardIdsOf, pickShowBoardId, projectBoardIdsInJoinOrder, serverCardPoint, shownBoxOp, wordCountOf, SHOWN_BOX_WIDTH };
export type { ShownCard };
export { ATTACHED_BOARD_NOTE, attachedBoardNoticeLineFor, BOARD_CONTEXT_NOTE, upgradedBoardRecord, changesForReader, unreadChangeRefusalOf, shownCardUpdateRefusalOf, changedSinceRefusalOf, connectSession, disconnectSession, boardNoticeFor, isFiledFor, isListedFor, isSameProject, markRead, projectBoardsNoticeFor, recordPut, resolveBoardRef, summarizeBoard };
