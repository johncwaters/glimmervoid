import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { AgentChange } from '#shared/contracts/control/whiteboard-messages.ts';
import type { Board, BoardHead } from '#shared/contracts/whiteboard.ts';
import type { BoardBackdrop, BoardChrome, PaintedElement, TileKey, TileLod } from '#shared/contracts/whiteboard-tiles.ts';
import type { BoardLayout, Rect } from '#shared/whiteboard-layout-core.ts';
import { elementsInViewEstimate, lodForView, paintedBoundsOf, tileIdOf, tileKeysFor, tileRectOf } from '#shared/contracts/whiteboard-tile-core.ts';
import { sendControlMsg } from '../control-ws.ts';
import { elementTableOf } from '#shared/contracts/whiteboard-element-table.ts';
import { wireGraphOf } from './wire-paths-core.ts';
import type { WireGraph } from './wire-paths-core.ts';

const VIEW_SEND_DELAY_MS = 100;
const AGENT_RING_MS = 8000;

interface HeldTile {
  key: TileKey;
  rect: Rect;
  elementIds: Set<string>;
  raster: Uint8Array | null;
}

interface BlockTile {
  id: string;
  rect: Rect;
  raster: Uint8Array;
}

interface TiledBoard {
  version: number;
  lod: TileLod;
  layout: BoardLayout;
  blocks: BlockTile[];
  board: Board;
  elementCount: number;
  backdrop: BoardBackdrop | null;
  wireGraph: () => WireGraph;
}

interface TileState {
  boardId: string;
  version: number | null;
  head: BoardHead | null;
  elementCount: number | null;
  backdrop: BoardBackdrop | null;
  scale: number;
  chrome: BoardChrome | null;
  lod: TileLod;
  view: Rect;
  sentView: Rect;
  counted: { view: Rect; elementsInView: number } | null;
  sentTileIds: Set<string>;
  tiles: Map<string, HeldTile>;
  elementById: Map<string, PaintedElement>;
  assembled: TiledBoard | null;
}

const listeners: (() => void)[] = [];
let state: TileState | null = null;
let sendTimer: ReturnType<typeof setTimeout> | null = null;

interface AgentRing {
  boardId: string;
  boxIds: ReadonlySet<string>;
}

interface AgentChip {
  boardId: string;
  at: number;
  change: AgentChange;
}

interface LatestAgentChange extends AgentChip {
  trackedVersion: number;
}

let agentRing: AgentRing | null = null;
const latestAgentChangeByBoardId = new Map<string, LatestAgentChange>();
const dismissedAgentChangeAtByBoardId = new Map<string, number>();
let agentRingTimer: ReturnType<typeof setTimeout> | null = null;
const agentChangeListeners: ((sessionId: string, boardChange: AgentChip) => void)[] = [];
const unshownAgentChangeBySessionId = new Map<string, AgentChip>();

function notifyTilesChanged(): void {
  for (const listener of listeners) listener();
}

function rectsTouch(left: Rect, right: Rect): boolean {
  return left.x <= right.x + right.width && right.x <= left.x + left.width && left.y <= right.y + right.height && right.y <= left.y + left.height;
}

function bytesOf(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function sendView(current: TileState): void {
  if (sendTimer !== null) clearTimeout(sendTimer);
  sendTimer = null;
  current.sentView = current.view;
  current.sentTileIds = new Set(tileKeysFor(current.view, current.lod).map(tileIdOf));
  if (evictUnsentTiles(current, (tile) => tile.key.lod === current.lod && !rectsTouch(tile.rect, current.view))) notifyTilesChanged();
  sendControlMsg({ type: 'whiteboard-view', boardId: current.boardId, view: current.view, lod: current.lod, scale: current.scale, knownVersion: current.version });
}

function scheduleViewSend(current: TileState): void {
  if (sendTimer !== null) return;
  sendTimer = setTimeout(() => {
    sendTimer = null;
    if (state === current) sendView(current);
  }, VIEW_SEND_DELAY_MS);
}

function dropElementFromTiles(current: TileState, elementId: string): void {
  for (const tile of current.tiles.values()) tile.elementIds.delete(elementId);
}

function forgetUnheldElements(current: TileState): void {
  const heldIds = new Set<string>();
  for (const tile of current.tiles.values()) {
    for (const elementId of tile.elementIds) heldIds.add(elementId);
  }
  for (const elementId of [...current.elementById.keys()]) {
    if (!heldIds.has(elementId)) current.elementById.delete(elementId);
  }
}

function isViewRequested(current: TileState): boolean {
  return tileKeysFor(current.view, current.lod).every((key) => current.tiles.has(tileIdOf(key)) || current.sentTileIds.has(tileIdOf(key)));
}

function freshState(boardId: string, view: Rect, scale: number, lod: TileLod): TileState {
  return { boardId, version: null, head: null, elementCount: null, backdrop: null, scale, chrome: null, lod, view, sentView: view, counted: null, sentTileIds: new Set(), tiles: new Map(), elementById: new Map(), assembled: null };
}

function showTilesFor(boardId: string, view: Rect, scale: number): void {
  const isNewBoard = state?.boardId !== boardId;
  if (isNewBoard) forgetAgentRing();
  const known = isNewBoard || !state ? null : state;
  const lod = lodForView(scale, known?.elementCount ?? null, elementsInViewEstimate(view, known?.counted ?? null));
  const current = isNewBoard || !state ? freshState(boardId, view, scale, lod) : state;
  const isLodChanged = current.lod !== lod;
  state = current;
  current.view = view;
  current.scale = scale;
  current.lod = lod;
  if (isNewBoard || isLodChanged || current.version === null || !isViewRequested(current)) {
    sendView(current);
    return;
  }
  scheduleViewSend(current);
}

function evictUnsentTiles(current: TileState, isEvictable: (tile: HeldTile) => boolean): boolean {
  let isEvicted = false;
  for (const [tileId, tile] of [...current.tiles]) {
    if (current.sentTileIds.has(tileId) || !isEvictable(tile)) continue;
    current.tiles.delete(tileId);
    isEvicted = true;
  }
  if (!isEvicted) return false;
  forgetUnheldElements(current);
  current.assembled = null;
  return true;
}

function holdTile(current: TileState, tile: ServerMessageOf<'whiteboard-tiles'>['tiles'][number]): void {
  const elementIds = new Set<string>();
  for (const painted of tile.elements) {
    current.elementById.set(painted.element.id, painted);
    elementIds.add(painted.element.id);
  }
  current.tiles.set(tileIdOf(tile.key), { key: tile.key, rect: tileRectOf(tile.key), elementIds, raster: tile.raster ? bytesOf(tile.raster) : null });
}

function applyBoardTiles(message: ServerMessageOf<'whiteboard-tiles'>): void {
  const current = state;
  if (!current || current.boardId !== message.boardId) return;
  if (message.chrome) {
    current.tiles.clear();
    current.elementById.clear();
    current.chrome = message.chrome;
  }
  if (!current.chrome) return;
  current.head = message.head;
  current.elementCount = message.elementCount;
  if (message.elementsInView !== null) current.counted = { view: current.sentView, elementsInView: message.elementsInView };
  current.backdrop = message.backdrop;
  current.version = message.version;
  dropUntrackedAgentChange(message.boardId, message.version);
  recordLatestAgentChange(message);
  for (const tile of message.tiles) holdTile(current, tile);
  evictUnsentTiles(current, () => true);
  current.assembled = null;
  notifyTilesChanged();
  followElementCountDetail(current);
}

function recordLatestAgentChange({ boardId, version, latestAgentChange }: ServerMessageOf<'whiteboard-tiles'>): void {
  if (!latestAgentChange || dismissedAgentChangeAtByBoardId.get(boardId) === latestAgentChange.at) return;
  latestAgentChangeByBoardId.set(boardId, { boardId, at: latestAgentChange.at, change: latestAgentChange.change, trackedVersion: version });
}

function dropUntrackedAgentChange(boardId: string, snapshotVersion: number): void {
  const latestChange = latestAgentChangeByBoardId.get(boardId);
  if (!latestChange || latestChange.trackedVersion >= snapshotVersion) return;
  latestAgentChangeByBoardId.delete(boardId);
}

function followElementCountDetail(current: TileState): void {
  if (state !== current || lodForView(current.scale, current.elementCount, elementsInViewEstimate(current.view, current.counted)) === current.lod) return;
  showTilesFor(current.boardId, current.view, current.scale);
}

function placeChangedElement(current: TileState, painted: PaintedElement): void {
  dropElementFromTiles(current, painted.element.id);
  const bounds = paintedBoundsOf(painted.element);
  let isHeld = false;
  for (const tile of current.tiles.values()) {
    if (tile.key.lod === 'blocks' || !rectsTouch(tile.rect, bounds)) continue;
    tile.elementIds.add(painted.element.id);
    isHeld = true;
  }
  if (isHeld) {
    current.elementById.set(painted.element.id, painted);
    return;
  }
  current.elementById.delete(painted.element.id);
}

function applyBoardTileDiff(message: ServerMessageOf<'whiteboard-tile-diff'>): void {
  const current = state;
  if (!current || current.boardId !== message.boardId) return;
  if (current.version !== message.fromVersion) {
    current.version = null;
    sendView(current);
    return;
  }
  for (const removedId of message.diff.removedIds) {
    dropElementFromTiles(current, removedId);
    current.elementById.delete(removedId);
  }
  for (const painted of message.diff.changed) placeChangedElement(current, painted);
  followLatestAgentChange(message.diff.removedIds, message.diff.changed, message.toVersion);
  for (const tile of message.diff.rasters) {
    const held = current.tiles.get(tileIdOf(tile.key));
    if (held) held.raster = tile.raster ? bytesOf(tile.raster) : null;
  }
  if (message.diff.chrome) current.chrome = message.diff.chrome;
  current.head = message.head;
  current.elementCount = message.elementCount;
  current.backdrop = message.backdrop;
  current.version = message.toVersion;
  current.assembled = null;
  notifyTilesChanged();
  followElementCountDetail(current);
}

function followLatestAgentChange(removedIds: readonly string[], changed: readonly PaintedElement[], toVersion: number): void {
  const latestChange = state ? latestAgentChangeByBoardId.get(state.boardId) : undefined;
  if (!latestChange) return;
  const removed = new Set(removedIds);
  const changedById = new Map(changed.map(({ element }) => [element.id, element]));
  const boxes = latestChange.change.boxes.flatMap((box) => {
    if (removed.has(box.id)) return [];
    const changedBox = changedById.get(box.id);
    if (changedBox?.kind !== 'box') return [box];
    return [{ ...box, rect: { x: changedBox.x, y: changedBox.y, width: changedBox.width, height: changedBox.height } }];
  });
  if (boxes.length === 0) {
    latestAgentChangeByBoardId.delete(latestChange.boardId);
    return;
  }
  latestAgentChangeByBoardId.set(latestChange.boardId, { ...latestChange, trackedVersion: toVersion, change: { ...latestChange.change, boxes } });
}

function forgetAgentRing(): void {
  if (agentRingTimer !== null) clearTimeout(agentRingTimer);
  agentRingTimer = null;
  agentRing = null;
}

function applyAgentChange(message: ServerMessageOf<'whiteboard-agent-change'>): void {
  const boardChange: AgentChip = { boardId: message.boardId, at: message.at, change: message.change };
  unshownAgentChangeBySessionId.set(message.change.author.id, boardChange);
  for (const listener of agentChangeListeners) listener(message.change.author.id, boardChange);
  latestAgentChangeByBoardId.set(message.boardId, { ...boardChange, trackedVersion: message.version });
  if (state?.boardId !== message.boardId) {
    notifyTilesChanged();
    return;
  }
  ringAgentChange(message.boardId, message.change.boxes);
}

function ringAgentChange(boardId: string, boxes: readonly { id: string }[]): void {
  if (agentRingTimer !== null) clearTimeout(agentRingTimer);
  agentRing = { boardId, boxIds: new Set(boxes.map((box) => box.id)) };
  agentRingTimer = setTimeout(endAgentRing, AGENT_RING_MS);
  notifyTilesChanged();
}

function onAgentChange(listener: (sessionId: string, boardChange: AgentChip) => void): () => void {
  agentChangeListeners.push(listener);
  return () => {
    const listenerIndex = agentChangeListeners.indexOf(listener);
    if (listenerIndex >= 0) agentChangeListeners.splice(listenerIndex, 1);
  };
}

function unshownAgentChangeOf(sessionId: string): AgentChip | null {
  return unshownAgentChangeBySessionId.get(sessionId) ?? null;
}

function markAgentChangeShown(sessionId: string, shownChange: AgentChange): void {
  if (unshownAgentChangeBySessionId.get(sessionId)?.change !== shownChange) return;
  unshownAgentChangeBySessionId.delete(sessionId);
}

function changedCardsOf(change: AgentChange): string {
  const [onlyBox] = change.boxes;
  return change.boxes.length === 1 && onlyBox ? onlyBox.title : `${change.boxes.length} cards`;
}

function agentChangeSentence(change: AgentChange): string {
  return `${change.author.name} changed ${changedCardsOf(change)}`;
}

function endAgentRing(): void {
  agentRingTimer = null;
  if (!agentRing) return;
  agentRing = null;
  notifyTilesChanged();
}

function ringedAgentBoxIdsOf(boardId: string): ReadonlySet<string> {
  return agentRing?.boardId === boardId ? agentRing.boxIds : new Set();
}

function latestAgentChangeOf(boardId: string): AgentChange | null {
  return latestAgentChangeByBoardId.get(boardId)?.change ?? null;
}

function dismissAgentChange(): void {
  const dismissed = state ? latestAgentChangeByBoardId.get(state.boardId) : undefined;
  if (!dismissed) return;
  dismissedAgentChangeAtByBoardId.set(dismissed.boardId, dismissed.at);
  latestAgentChangeByBoardId.delete(dismissed.boardId);
  notifyTilesChanged();
}

function tiledBoardOf(boardId: string): TiledBoard | null {
  const current = state;
  if (!current || current.boardId !== boardId || current.version === null || !current.chrome || !current.head) return null;
  if (current.assembled) return current.assembled;
  const painted = [...current.elementById.values()].sort((left, right) => left.paintOrder - right.paintOrder);
  const records = elementTableOf(painted.flatMap(({ record }) => record ?? []));
  const blocks = [...current.tiles].flatMap(([id, tile]) => (tile.raster ? [{ id, rect: tile.rect, raster: tile.raster }] : []));
  const layout = { ...current.chrome, elements: painted.map(({ element }) => element), warnings: [] };
  const board = { ...current.head, elements: records };
  let wireGraph: WireGraph | null = null;
  const wireGraphOfLayout = () => {
    wireGraph ??= wireGraphOf(layout, board);
    return wireGraph;
  };
  current.assembled = { version: current.version, lod: current.lod, layout, blocks, board, elementCount: current.elementCount ?? 0, backdrop: current.backdrop, wireGraph: wireGraphOfLayout };
  return current.assembled;
}

function resyncTilesIfBehind(versionByBoardId: ReadonlyMap<string, number>): void {
  if (!state || state.version === null) return;
  const boardVersion = versionByBoardId.get(state.boardId);
  if (boardVersion === undefined) {
    forgetTilesOf(state.boardId);
    return;
  }
  if (boardVersion === state.version) return;
  state.version = null;
  sendView(state);
}

function resendTilesView(): void {
  if (!state) return;
  sendView(state);
}

function forgetTilesOf(boardId: string): void {
  latestAgentChangeByBoardId.delete(boardId);
  dismissedAgentChangeAtByBoardId.delete(boardId);
  if (state?.boardId !== boardId) return;
  if (sendTimer !== null) clearTimeout(sendTimer);
  sendTimer = null;
  state = null;
  forgetAgentRing();
  notifyTilesChanged();
}

function onTilesChanged(listener: () => void): void {
  listeners.push(listener);
}

export { agentChangeSentence, applyAgentChange, markAgentChangeShown, unshownAgentChangeOf, applyBoardTileDiff, applyBoardTiles, dismissAgentChange, forgetTilesOf, latestAgentChangeOf, onAgentChange, onTilesChanged, resendTilesView, resyncTilesIfBehind, ringAgentChange, ringedAgentBoxIdsOf, showTilesFor, tiledBoardOf };
export type { AgentChip, BlockTile };
