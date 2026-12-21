import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { AgentChange } from '#shared/contracts/control/whiteboard-messages.ts';
import type { PaintedElement } from '#shared/contracts/whiteboard-tiles.ts';

const AGENT_RING_MS = 8000;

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

interface TileStoreHook {
  activeBoardId(): string | null;
  notifyTilesChanged(): void;
  applyBoardTiles(message: ServerMessageOf<'whiteboard-tiles'>): void;
  applyBoardTileDiff(message: ServerMessageOf<'whiteboard-tile-diff'>): void;
  resyncTilesIfBehind(versionByBoardId: ReadonlyMap<string, number>): void;
  forgetTilesOf(boardId: string): void;
}

let tileStoreHook: TileStoreHook | null = null;
let agentRing: AgentRing | null = null;
const latestAgentChangeByBoardId = new Map<string, LatestAgentChange>();
const dismissedAgentChangeAtByBoardId = new Map<string, number>();
let agentRingTimer: ReturnType<typeof setTimeout> | null = null;
const agentChangeListeners: ((sessionId: string, boardChange: AgentChip) => void)[] = [];
const unshownAgentChangeBySessionId = new Map<string, AgentChip>();

export function registerTileStoreHook(hook: TileStoreHook): void {
  tileStoreHook = hook;
}

export function applyLoadedBoardTiles(message: ServerMessageOf<'whiteboard-tiles'>): void {
  tileStoreHook?.applyBoardTiles(message);
}

export function applyLoadedBoardTileDiff(message: ServerMessageOf<'whiteboard-tile-diff'>): void {
  tileStoreHook?.applyBoardTileDiff(message);
}

export function resyncLoadedTilesIfBehind(versionByBoardId: ReadonlyMap<string, number>): void {
  tileStoreHook?.resyncTilesIfBehind(versionByBoardId);
}

export function forgetLoadedTilesOf(boardId: string): void {
  forgetAgentChangeForBoard(boardId);
  tileStoreHook?.forgetTilesOf(boardId);
}

export function forgetAgentChangeForBoard(boardId: string): void {
  latestAgentChangeByBoardId.delete(boardId);
  dismissedAgentChangeAtByBoardId.delete(boardId);
}

export function recordLatestAgentChange({ boardId, version, latestAgentChange }: ServerMessageOf<'whiteboard-tiles'>): void {
  if (!latestAgentChange || dismissedAgentChangeAtByBoardId.get(boardId) === latestAgentChange.at) return;
  latestAgentChangeByBoardId.set(boardId, { boardId, at: latestAgentChange.at, change: latestAgentChange.change, trackedVersion: version });
}

export function dropUntrackedAgentChange(boardId: string, snapshotVersion: number): void {
  const latestChange = latestAgentChangeByBoardId.get(boardId);
  if (!latestChange || latestChange.trackedVersion >= snapshotVersion) return;
  latestAgentChangeByBoardId.delete(boardId);
}

export function followLatestAgentChangeForBoard(boardId: string, removedIds: readonly string[], changed: readonly PaintedElement[], toVersion: number): void {
  const latestChange = latestAgentChangeByBoardId.get(boardId);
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

export function forgetAgentRing(): void {
  if (agentRingTimer !== null) clearTimeout(agentRingTimer);
  agentRingTimer = null;
  agentRing = null;
}

function endAgentRing(): void {
  agentRingTimer = null;
  if (!agentRing) return;
  agentRing = null;
  tileStoreHook?.notifyTilesChanged();
}

export function ringAgentChange(boardId: string, boxes: readonly { id: string }[]): void {
  if (agentRingTimer !== null) clearTimeout(agentRingTimer);
  agentRing = { boardId, boxIds: new Set(boxes.map((box) => box.id)) };
  agentRingTimer = setTimeout(endAgentRing, AGENT_RING_MS);
  tileStoreHook?.notifyTilesChanged();
}

export function applyAgentChange(message: ServerMessageOf<'whiteboard-agent-change'>): void {
  const boardChange: AgentChip = { boardId: message.boardId, at: message.at, change: message.change };
  unshownAgentChangeBySessionId.set(message.change.author.id, boardChange);
  for (const listener of agentChangeListeners) listener(message.change.author.id, boardChange);
  latestAgentChangeByBoardId.set(message.boardId, { ...boardChange, trackedVersion: message.version });
  if (tileStoreHook?.activeBoardId() !== message.boardId) {
    tileStoreHook?.notifyTilesChanged();
    return;
  }
  ringAgentChange(message.boardId, message.change.boxes);
}

export function unshownAgentChangeOf(sessionId: string): AgentChip | null {
  return unshownAgentChangeBySessionId.get(sessionId) ?? null;
}

export function markAgentChangeShown(sessionId: string, shownChange: AgentChange): void {
  if (unshownAgentChangeBySessionId.get(sessionId)?.change !== shownChange) return;
  unshownAgentChangeBySessionId.delete(sessionId);
}

function changedCardsOf(change: AgentChange): string {
  const [onlyBox] = change.boxes;
  return change.boxes.length === 1 && onlyBox ? onlyBox.title : `${change.boxes.length} cards`;
}

export function agentChangeSentence(change: AgentChange): string {
  return `${change.author.name} changed ${changedCardsOf(change)}`;
}

export function ringedAgentBoxIdsOf(boardId: string): ReadonlySet<string> {
  return agentRing?.boardId === boardId ? agentRing.boxIds : new Set();
}

export function latestAgentChangeOf(boardId: string): AgentChange | null {
  return latestAgentChangeByBoardId.get(boardId)?.change ?? null;
}

export function dismissAgentChangeForBoard(boardId: string): void {
  const dismissed = latestAgentChangeByBoardId.get(boardId);
  if (!dismissed) return;
  dismissedAgentChangeAtByBoardId.set(dismissed.boardId, dismissed.at);
  latestAgentChangeByBoardId.delete(dismissed.boardId);
  tileStoreHook?.notifyTilesChanged();
}
