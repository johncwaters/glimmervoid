import type { SessionState } from '#shared/states.ts';
import { STATES } from '#shared/states.ts';
import { MONITORING_ICON, STATE_ICONS } from '#shared/state-icons.ts';
import type { StatusIcon } from '#shared/state-icons.ts';
import type { Rect } from '#shared/whiteboard-layout-core.ts';
import { pathLengthOf } from '../whiteboard/wire-paths-core.ts';
import type { WireGraph } from '../whiteboard/wire-paths-core.ts';

export interface Point {
  x: number;
  y: number;
}

export type MarkKind = 'orchestrator' | 'branch' | 'subagent';
type MarkPhase = 'resting' | 'travelling' | 'working' | 'waiting';
type TintTier = 'read' | 'edited';

export interface AgentSource {
  sessionId: string;
  parentId: string | null;
  isOrchestrator: boolean;
  name: string;
  state: SessionState;
  isAwaitingBackgroundTasks: boolean;
  homeBoxIds: readonly string[];
  workedBoxId: string | null;
  subagents: readonly { subagentId: string; workedBoxId: string | null }[];
}

export interface AgentRow {
  agentId: string;
  parentId: string | null;
  kind: MarkKind;
  name: string;
  state: SessionState;
  icon: StatusIcon;
  homeBoxIds: readonly string[];
  workedBoxId: string | null;
}

interface Leg {
  route: readonly Point[];
  routeLength: number;
  startMs: number;
  durationMs: number;
  targetKey: string;
}

interface MoveQueue {
  settledPoint: Point;
  settledKey: string;
  legs: readonly Leg[];
}

interface MarkTarget {
  key: string;
  boxId: string | null;
  point: Point;
}

interface QueuedBox {
  boxId: string;
  cost: number;
}

interface BoxTint {
  tier: TintTier;
  isWaiting: boolean;
}

const ARRIVE_MS = 480;
const STATUS_PING_MS = 1600;
const FADE_OUT_MS = 2000;
const MESSAGE_FRESH_MS = 60000;
const PULSE_HEAD_SIZE = 6;
const CHAIN_MAX_MS = 2000;
const SHORTEST_LEG_MS = 150;
const MARK_CHIP_SIZE = 20;
const MARK_INSET = 6;
const MARK_SLOT_STEP = 24;
const REST_GAP = 40;
const ACTIVE_STATES: ReadonlySet<SessionState> = new Set([STATES.RUNNING, STATES.WAITING]);

function isActiveState(state: SessionState): boolean {
  return ACTIVE_STATES.has(state);
}

function iconOf(state: SessionState, isAwaitingBackgroundTasks: boolean): StatusIcon {
  return state === STATES.RUNNING && isAwaitingBackgroundTasks ? MONITORING_ICON : STATE_ICONS[state];
}

export function rosterOf(sources: readonly AgentSource[]): AgentRow[] {
  return sources.flatMap((source) => {
    const kind: MarkKind = source.isOrchestrator ? 'orchestrator' : 'branch';
    const row: AgentRow = { agentId: source.sessionId, parentId: source.parentId, kind, name: source.name, state: source.state, icon: iconOf(source.state, source.isAwaitingBackgroundTasks), homeBoxIds: source.homeBoxIds, workedBoxId: source.workedBoxId };
    if (!isActiveState(source.state)) return [row];
    const subagentRows = source.subagents.flatMap(({ subagentId, workedBoxId }) => workedBoxId === null ? [] : [{ ...row, agentId: `${source.sessionId}/${subagentId}`, parentId: source.sessionId, kind: 'subagent' as const, name: subagentId, homeBoxIds: [], workedBoxId }]);
    return [row, ...subagentRows];
  });
}

function childIdsByParentIdOf(roster: readonly AgentRow[]): Map<string, string[]> {
  const childIdsByParentId = new Map<string, string[]>();
  for (const row of roster) {
    if (row.parentId === null) continue;
    const childIds = childIdsByParentId.get(row.parentId) ?? [];
    childIds.push(row.agentId);
    childIdsByParentId.set(row.parentId, childIds);
  }
  return childIdsByParentId;
}

function lineageOf(roster: readonly AgentRow[], agentId: string): Set<string> {
  const parentIdByAgentId = new Map(roster.map((row) => [row.agentId, row.parentId]));
  const childIdsByParentId = childIdsByParentIdOf(roster);
  const lineage = new Set<string>([agentId]);
  for (let ancestorId = parentIdByAgentId.get(agentId) ?? null; ancestorId !== null && !lineage.has(ancestorId); ancestorId = parentIdByAgentId.get(ancestorId) ?? null) lineage.add(ancestorId);
  const descendantQueue = [agentId];
  while (descendantQueue.length > 0) {
    for (const childId of childIdsByParentId.get(descendantQueue.shift() ?? '') ?? []) {
      if (lineage.has(childId)) continue;
      lineage.add(childId);
      descendantQueue.push(childId);
    }
  }
  return lineage;
}

function pipStatesOf(roster: readonly AgentRow[], agentId: string, childIdsByParentId: ReadonlyMap<string, readonly string[]>): SessionState[] {
  const stateByAgentId = new Map(roster.map((row) => [row.agentId, row.state]));
  return (childIdsByParentId.get(agentId) ?? []).flatMap((childId) => {
    const childState = stateByAgentId.get(childId);
    return childState !== undefined && isActiveState(childState) ? [childState] : [];
  });
}

function pushQueuedBox(queue: QueuedBox[], entry: QueuedBox): void {
  queue.push(entry);
  for (let index = queue.length - 1; index > 0;) {
    const parentIndex = (index - 1) >> 1;
    const parent = queue[parentIndex] as QueuedBox;
    if (parent.cost <= entry.cost) return;
    queue[index] = parent;
    queue[parentIndex] = entry;
    index = parentIndex;
  }
}

function popCheapestBox(queue: QueuedBox[]): QueuedBox | undefined {
  const cheapest = queue[0];
  const last = queue.pop();
  if (cheapest === undefined || last === undefined || queue.length === 0) return cheapest;
  queue[0] = last;
  for (let index = 0; ;) {
    const leftIndex = index * 2 + 1;
    const rightIndex = leftIndex + 1;
    const costAt = (at: number) => queue[at]?.cost ?? Number.POSITIVE_INFINITY;
    const leftOrSelf = costAt(leftIndex) < costAt(index) ? leftIndex : index;
    const smallestIndex = costAt(rightIndex) < costAt(leftOrSelf) ? rightIndex : leftOrSelf;
    if (smallestIndex === index) return cheapest;
    const moved = queue[index] as QueuedBox;
    queue[index] = queue[smallestIndex] as QueuedBox;
    queue[smallestIndex] = moved;
    index = smallestIndex;
  }
}

function planRoute(graph: WireGraph, fromBoxId: string | null, toBoxId: string | null): Point[] {
  if (fromBoxId === null || toBoxId === null || fromBoxId === toBoxId) return [];
  const costByBoxId = new Map<string, number>([[fromBoxId, 0]]);
  const arrivalByBoxId = new Map<string, { fromBoxId: string; points: readonly Point[] }>();
  const visited = new Set<string>();
  const queue: QueuedBox[] = [{ boxId: fromBoxId, cost: 0 }];
  for (let cheapest = popCheapestBox(queue); cheapest !== undefined && cheapest.boxId !== toBoxId; cheapest = popCheapestBox(queue)) {
    if (visited.has(cheapest.boxId)) continue;
    visited.add(cheapest.boxId);
    for (const edge of graph.edgesByBoxId.get(cheapest.boxId) ?? []) {
      const cost = cheapest.cost + edge.length;
      const known = costByBoxId.get(edge.toBoxId);
      if (visited.has(edge.toBoxId) || (known !== undefined && known <= cost)) continue;
      costByBoxId.set(edge.toBoxId, cost);
      arrivalByBoxId.set(edge.toBoxId, { fromBoxId: cheapest.boxId, points: edge.points });
      pushQueuedBox(queue, { boxId: edge.toBoxId, cost });
    }
  }
  const legs: (readonly Point[])[] = [];
  for (let arrival = arrivalByBoxId.get(toBoxId); arrival !== undefined; arrival = arrivalByBoxId.get(arrival.fromBoxId)) legs.push(arrival.points);
  return legs.reverse().flat();
}

export function markAnchorOf(rect: Rect, slot: number): Point {
  return { x: rect.x + rect.width - MARK_CHIP_SIZE / 2 - MARK_INSET - slot * MARK_SLOT_STEP, y: rect.y };
}

export function restPointAbove(planTitleAt: Point | null, mapRects: readonly Rect[]): Point {
  if (planTitleAt !== null) return { x: planTitleAt.x + MARK_CHIP_SIZE, y: planTitleAt.y - REST_GAP };
  if (mapRects.length === 0) return { x: 0, y: 0 };
  const left = Math.min(...mapRects.map((rect) => rect.x));
  const top = Math.min(...mapRects.map((rect) => rect.y));
  return { x: left + MARK_CHIP_SIZE, y: top - REST_GAP };
}

function restingQueueAt(target: MarkTarget): MoveQueue {
  return { settledPoint: target.point, settledKey: target.key, legs: [] };
}

function legEndMs(leg: Leg): number {
  return leg.startMs + leg.durationMs;
}

function lastTargetKeyOf(queue: MoveQueue): string {
  return queue.legs.at(-1)?.targetKey ?? queue.settledKey;
}

function settledAt(queue: MoveQueue, nowMs: number): MoveQueue {
  const finishedLegs = queue.legs.filter((leg) => legEndMs(leg) <= nowMs);
  const lastFinished = finishedLegs.at(-1);
  if (lastFinished === undefined) return queue;
  return { settledPoint: lastFinished.route.at(-1) ?? queue.settledPoint, settledKey: lastFinished.targetKey, legs: queue.legs.filter((leg) => legEndMs(leg) > nowMs) };
}

function withoutOvertakenLegs(queue: MoveQueue, nowMs: number): MoveQueue {
  return { ...queue, legs: queue.legs.filter((leg) => leg.startMs <= nowMs) };
}

function chainEndMsOf(queue: MoveQueue, nowMs: number): number {
  const lastLeg = queue.legs.at(-1);
  return lastLeg === undefined ? nowMs : Math.max(nowMs, legEndMs(lastLeg));
}

function queueMove(queue: MoveQueue, target: MarkTarget, nowMs: number, routeFrom: (fromKey: string, toKey: string) => readonly Point[], isReducedMotion: boolean): MoveQueue {
  if (lastTargetKeyOf(queue) === target.key) return queue;
  if (isReducedMotion) return restingQueueAt(target);
  const settledQueue = settledAt(queue, nowMs);
  const isBehind = nowMs + CHAIN_MAX_MS - chainEndMsOf(settledQueue, nowMs) < SHORTEST_LEG_MS;
  const keptQueue = isBehind ? withoutOvertakenLegs(settledQueue, nowMs) : settledQueue;
  const chainEndMs = chainEndMsOf(keptQueue, nowMs);
  const durationMs = Math.max(SHORTEST_LEG_MS, Math.min(ARRIVE_MS, nowMs + CHAIN_MAX_MS - chainEndMs));
  const lastLeg = keptQueue.legs.at(-1);
  const fromPoint = lastLeg?.route.at(-1) ?? keptQueue.settledPoint;
  const fromKey = lastLeg?.targetKey ?? keptQueue.settledKey;
  const route = [fromPoint, ...routeFrom(fromKey, target.key), target.point];
  const leg: Leg = { route, routeLength: pathLengthOf(route), startMs: chainEndMs, durationMs, targetKey: target.key };
  return { ...keptQueue, legs: [...keptQueue.legs, leg] };
}

function easeOutQuart(progress: number): number {
  return 1 - (1 - progress) ** 4;
}

function pointAlong(route: readonly Point[], distance: number): Point {
  let remaining = distance;
  for (let index = 1; index < route.length; index += 1) {
    const from = route[index - 1] as Point;
    const to = route[index] as Point;
    const segmentLength = Math.hypot(to.x - from.x, to.y - from.y);
    if (remaining <= segmentLength && segmentLength > 0) return { x: from.x + ((to.x - from.x) * remaining) / segmentLength, y: from.y + ((to.y - from.y) * remaining) / segmentLength };
    remaining -= segmentLength;
  }
  return route.at(-1) ?? { x: 0, y: 0 };
}

function markAt(queue: MoveQueue, nowMs: number): { point: Point; key: string; isMoving: boolean } {
  const settledQueue = settledAt(queue, nowMs);
  const movingLeg = settledQueue.legs.find((leg) => leg.startMs <= nowMs);
  if (movingLeg === undefined) return { point: settledQueue.settledPoint, key: settledQueue.settledKey, isMoving: settledQueue.legs.length > 0 };
  const progress = easeOutQuart(Math.min(1, (nowMs - movingLeg.startMs) / movingLeg.durationMs));
  return { point: pointAlong(movingLeg.route, movingLeg.routeLength * progress), key: movingLeg.targetKey, isMoving: true };
}

function markPhaseOf(state: SessionState, isMoving: boolean, isHome: boolean): MarkPhase {
  if (state === STATES.WAITING) return 'waiting';
  if (isMoving) return 'travelling';
  return isActiveState(state) && !isHome ? 'working' : 'resting';
}

export function tierByBoxIdOf(presences: readonly { state: SessionState; readBoxIds: readonly string[]; editedBoxIds: readonly string[] }[]): Map<string, BoxTint> {
  const tintByBoxId = new Map<string, BoxTint>();
  const offer = (boxId: string, tier: TintTier, isWaiting: boolean) => {
    const shown = tintByBoxId.get(boxId);
    tintByBoxId.set(boxId, { tier: shown?.tier === 'edited' ? 'edited' : tier, isWaiting: isWaiting || shown?.isWaiting === true });
  };
  for (const presence of presences) {
    if (!isActiveState(presence.state)) continue;
    const isWaiting = presence.state === STATES.WAITING;
    for (const boxId of presence.readBoxIds) offer(boxId, 'read', isWaiting);
    for (const boxId of presence.editedBoxIds) offer(boxId, 'edited', isWaiting);
  }
  return tintByBoxId;
}

export interface MarkTrack {
  queue: MoveQueue;
  row: AgentRow;
}

export interface ShownMark {
  agentId: string;
  kind: MarkKind;
  name: string;
  state: SessionState;
  icon: StatusIcon;
  phase: MarkPhase;
  point: Point;
  boxId: string | null;
  pipStates: readonly SessionState[];
}

export interface MarkPlaces {
  boxRectOf: (boxId: string) => Rect | null;
  restPoint: Point;
}

const BOX_KEY_PREFIX = 'box:';
const REST_KEY = 'rest';
const RETURN_KEY_PREFIX = 'return:';

function boxIdOfKey(key: string): string | null {
  return key.startsWith(BOX_KEY_PREFIX) ? key.slice(BOX_KEY_PREFIX.length) : null;
}

export function routeFromKeys(graph: WireGraph): (fromKey: string, toKey: string) => readonly Point[] {
  return (fromKey, toKey) => planRoute(graph, boxIdOfKey(fromKey), boxIdOfKey(toKey));
}

function boxTargetOf(boxId: string | null, slot: number, places: MarkPlaces): MarkTarget | null {
  const rect = boxId === null ? null : places.boxRectOf(boxId);
  if (boxId === null || rect === null) return null;
  return { key: `${BOX_KEY_PREFIX}${boxId}`, boxId, point: markAnchorOf(rect, slot) };
}

function homeTargetOf(row: AgentRow, slot: number, places: MarkPlaces, pointByAgentId: ReadonlyMap<string, Point>): MarkTarget | null {
  if (row.kind === 'orchestrator') return { key: REST_KEY, boxId: null, point: places.restPoint };
  if (row.kind === 'branch') return row.homeBoxIds.reduce<MarkTarget | null>((found, homeBoxId) => found ?? boxTargetOf(homeBoxId, slot, places), null);
  const parentPoint = row.parentId === null ? undefined : pointByAgentId.get(row.parentId);
  return parentPoint === undefined ? null : { key: `mark:${row.parentId}`, boxId: null, point: parentPoint };
}

function slotKeyOf(row: AgentRow): string {
  if (isActiveState(row.state) && row.workedBoxId !== null) return `${BOX_KEY_PREFIX}${row.workedBoxId}`;
  const [homeBoxId] = row.homeBoxIds;
  return row.kind === 'branch' && homeBoxId !== undefined ? `${BOX_KEY_PREFIX}${homeBoxId}` : `${REST_KEY}:${row.agentId}`;
}

function slotByAgentIdOf(roster: readonly AgentRow[]): Map<string, number> {
  const takenCountByKey = new Map<string, number>();
  return new Map(roster.map((row) => {
    const slotKey = slotKeyOf(row);
    const slot = takenCountByKey.get(slotKey) ?? 0;
    takenCountByKey.set(slotKey, slot + 1);
    return [row.agentId, slot];
  }));
}

function lastTargetOf(track: MarkTrack | undefined): MarkTarget | null {
  if (track === undefined) return null;
  const key = lastTargetKeyOf(track.queue);
  return { key, boxId: boxIdOfKey(key), point: track.queue.legs.at(-1)?.route.at(-1) ?? track.queue.settledPoint };
}

function queueToward(track: MarkTrack | undefined, target: MarkTarget, startTarget: MarkTarget, nowMs: number, routeFrom: (fromKey: string, toKey: string) => readonly Point[], isReducedMotion: boolean): MoveQueue {
  const queue = settledAt(track?.queue ?? restingQueueAt(startTarget), nowMs);
  const isSettledOnTarget = queue.legs.length === 0 && queue.settledKey === target.key;
  if (isSettledOnTarget) return restingQueueAt(target);
  return queueMove(queue, target, nowMs, routeFrom, isReducedMotion);
}

export function stepMarks(tracks: ReadonlyMap<string, MarkTrack>, roster: readonly AgentRow[], places: MarkPlaces, routeFrom: (fromKey: string, toKey: string) => readonly Point[], nowMs: number, isReducedMotion: boolean): { tracks: Map<string, MarkTrack>; marks: ShownMark[]; isMoving: boolean } {
  const nextTracks = new Map<string, MarkTrack>();
  const marks: ShownMark[] = [];
  const pointByAgentId = new Map<string, Point>();
  const slotByAgentId = slotByAgentIdOf(roster);
  const childIdsByParentId = childIdsByParentIdOf(roster);
  let isMoving = false;
  for (const row of roster) {
    const slot = slotByAgentId.get(row.agentId) ?? 0;
    const track = tracks.get(row.agentId);
    const homeTarget = homeTargetOf(row, slot, places, pointByAgentId) ?? lastTargetOf(track);
    const workTarget = isActiveState(row.state) ? boxTargetOf(row.workedBoxId, slot, places) : null;
    const target = workTarget ?? homeTarget;
    if (target === null) continue;
    const queue = queueToward(track, target, homeTarget ?? target, nowMs, routeFrom, isReducedMotion);
    const position = markAt(queue, nowMs);
    const phase = markPhaseOf(row.state, position.isMoving, target === homeTarget);
    nextTracks.set(row.agentId, { queue, row });
    pointByAgentId.set(row.agentId, position.point);
    isMoving = isMoving || position.isMoving;
    marks.push({ agentId: row.agentId, kind: row.kind, name: row.name, state: row.state, icon: row.icon, phase, point: position.point, boxId: position.isMoving ? null : target.boxId, pipStates: pipStatesOf(roster, row.agentId, childIdsByParentId) });
  }
  for (const [agentId, track] of tracks) {
    if (nextTracks.has(agentId) || isReducedMotion) continue;
    const returning = returningSubagentOf(track, nextTracks, routeFrom, nowMs);
    if (returning === null) continue;
    nextTracks.set(agentId, returning.track);
    isMoving = true;
    marks.push(returning.mark);
  }
  return { tracks: nextTracks, marks, isMoving };
}

function returningSubagentOf(track: MarkTrack, nextTracks: ReadonlyMap<string, MarkTrack>, routeFrom: (fromKey: string, toKey: string) => readonly Point[], nowMs: number): { track: MarkTrack; mark: ShownMark } | null {
  const { row } = track;
  const sessionTarget = row.kind === 'subagent' && row.parentId !== null ? lastTargetOf(nextTracks.get(row.parentId)) : null;
  if (row.parentId === null || sessionTarget === null) return null;
  const target: MarkTarget = { key: `${RETURN_KEY_PREFIX}${row.parentId}`, boxId: null, point: sessionTarget.point };
  const queue = queueToward(track, target, target, nowMs, routeFrom, false);
  const position = markAt(queue, nowMs);
  if (!position.isMoving) return null;
  return { track: { queue, row }, mark: { agentId: row.agentId, kind: row.kind, name: row.name, state: row.state, icon: row.icon, phase: 'travelling', point: position.point, boxId: null, pipStates: [] } };
}

export interface ShownTint extends BoxTint {
  boxId: string;
  rect: Rect;
}

export function shownTintsOf(tintByBoxId: ReadonlyMap<string, BoxTint>, shownBoundsOf: (boxId: string) => Rect | null): ShownTint[] {
  return [...tintByBoxId].flatMap(([boxId, tint]) => {
    const rect = shownBoundsOf(boxId);
    return rect === null ? [] : [{ ...tint, boxId, rect }];
  });
}

export function placementOf(area: Point | Rect): { transform: string; width: string; height: string } {
  if ('width' in area) return { transform: `translate(${area.x}px, ${area.y}px)`, width: `${area.width}px`, height: `${area.height}px` };
  return { transform: `translate(${area.x - MARK_CHIP_SIZE / 2}px, ${area.y - MARK_CHIP_SIZE / 2}px)`, width: '', height: '' };
}

export function isDimmedMark(roster: readonly AgentRow[], hoveredAgentId: string | null, selectedAgentId: string | null): (agentId: string) => boolean {
  const focusedAgentId = [hoveredAgentId, selectedAgentId].find((agentId): agentId is string => agentId !== null && roster.some((row) => row.agentId === agentId));
  if (focusedAgentId === undefined) return () => false;
  const lineage = lineageOf(roster, focusedAgentId);
  return (agentId) => !lineage.has(agentId);
}

interface SentAgentMessage {
  fromSessionId: string;
  toSessionId: string;
  at: number;
}

interface Pulse {
  key: string;
  toAgentId: string;
  route: readonly Point[];
  routeLength: number;
  startMs: number;
  isDrawn: boolean;
}

export interface MessageSender {
  sessionId: string;
  messages: readonly SentAgentMessage[];
}

export interface PulseState {
  pulses: readonly Pulse[];
  senderIds: ReadonlySet<string>;
  seenKeys: ReadonlySet<string>;
  unresolvedSinceMsByKey: ReadonlyMap<string, number>;
}

export const NO_PULSES: PulseState = { pulses: [], senderIds: new Set(), seenKeys: new Set(), unresolvedSinceMsByKey: new Map() };

interface PulseSegment {
  transform: string;
  width: string;
}

export interface ShownPulse {
  key: string;
  segments: readonly PulseSegment[];
  headTransform: string;
  opacity: number;
}

interface PulseClock {
  nowMs: number;
  isReducedMotion: boolean;
}

function pulseKeyOf(message: SentAgentMessage): string {
  return `${message.fromSessionId}>${message.toSessionId}@${message.at}`;
}

function pulseEndMsOf(pulse: Pulse): number {
  return pulse.startMs + ARRIVE_MS + (pulse.isDrawn ? FADE_OUT_MS : STATUS_PING_MS);
}

function pulseFor(message: SentAgentMessage, tracks: ReadonlyMap<string, MarkTrack>, pointByAgentId: ReadonlyMap<string, Point>, routeFrom: (fromKey: string, toKey: string) => readonly Point[], clock: PulseClock): Pulse | null {
  const fromPoint = pointByAgentId.get(message.fromSessionId);
  const toPoint = pointByAgentId.get(message.toSessionId);
  const fromTrack = tracks.get(message.fromSessionId);
  const toTrack = tracks.get(message.toSessionId);
  if (fromPoint === undefined || toPoint === undefined || fromTrack === undefined || toTrack === undefined) return null;
  const key = pulseKeyOf(message);
  if (clock.isReducedMotion) return { key, toAgentId: message.toSessionId, route: [], routeLength: 0, startMs: clock.nowMs - ARRIVE_MS, isDrawn: false };
  const route = [fromPoint, ...routeFrom(lastTargetKeyOf(fromTrack.queue), lastTargetKeyOf(toTrack.queue)), toPoint];
  return { key, toAgentId: message.toSessionId, route, routeLength: pathLengthOf(route), startMs: clock.nowMs, isDrawn: true };
}

function segmentsDrawnTo(route: readonly Point[], drawnLength: number): PulseSegment[] {
  let segmentStart = 0;
  return route.slice(1).flatMap((to, index) => {
    const from = route[index] as Point;
    const segmentLength = Math.hypot(to.x - from.x, to.y - from.y);
    const drawnShare = segmentLength === 0 ? 0 : Math.min(1, Math.max(0, (drawnLength - segmentStart) / segmentLength));
    segmentStart += segmentLength;
    if (segmentLength === 0) return [];
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    return [{ transform: `translate(${from.x}px, ${from.y}px) rotate(${angle}rad) scaleX(${drawnShare})`, width: `${segmentLength}px` }];
  });
}

function shownPulseOf(pulse: Pulse, nowMs: number): ShownPulse {
  const elapsedMs = nowMs - pulse.startMs;
  const drawnLength = pulse.routeLength * easeOutQuart(Math.min(1, elapsedMs / ARRIVE_MS));
  const head = pointAlong(pulse.route, drawnLength);
  const opacity = 1 - Math.min(1, Math.max(0, (elapsedMs - ARRIVE_MS) / FADE_OUT_MS));
  return { key: pulse.key, segments: segmentsDrawnTo(pulse.route, drawnLength), headTransform: `translate(${head.x - PULSE_HEAD_SIZE / 2}px, ${head.y - PULSE_HEAD_SIZE / 2}px)`, opacity };
}

function isPinging(pulse: Pulse, nowMs: number): boolean {
  const arrivedMs = pulse.startMs + ARRIVE_MS;
  return nowMs >= arrivedMs && nowMs < arrivedMs + STATUS_PING_MS;
}

export function stepPulses(state: PulseState, senders: readonly MessageSender[], tracks: ReadonlyMap<string, MarkTrack>, marks: readonly ShownMark[], routeFrom: (fromKey: string, toKey: string) => readonly Point[], clock: PulseClock): { state: PulseState; pulses: ShownPulse[]; pingedAgentIds: Set<string>; isAnimating: boolean } {
  const pointByAgentId = new Map(marks.map((mark) => [mark.agentId, mark.point]));
  const seenKeys = new Set<string>();
  const unresolvedSinceMsByKey = new Map<string, number>();
  const freshPulses: Pulse[] = [];
  for (const sender of senders) {
    const isNewSender = !state.senderIds.has(sender.sessionId);
    for (const message of sender.messages) {
      const key = pulseKeyOf(message);
      const unresolvedSinceMs = state.unresolvedSinceMsByKey.get(key) ?? clock.nowMs;
      const isStale = isNewSender || state.seenKeys.has(key) || clock.nowMs - unresolvedSinceMs > MESSAGE_FRESH_MS;
      const pulse = isStale ? null : pulseFor(message, tracks, pointByAgentId, routeFrom, clock);
      if (!isStale && pulse === null) {
        unresolvedSinceMsByKey.set(key, unresolvedSinceMs);
        continue;
      }
      seenKeys.add(key);
      if (pulse !== null) freshPulses.push(pulse);
    }
  }
  const livePulses = [...state.pulses, ...freshPulses].filter((pulse) => pulseEndMsOf(pulse) > clock.nowMs);
  return {
    state: { pulses: livePulses, senderIds: new Set(senders.map((sender) => sender.sessionId)), seenKeys, unresolvedSinceMsByKey },
    pulses: livePulses.filter((pulse) => pulse.isDrawn).map((pulse) => shownPulseOf(pulse, clock.nowMs)),
    pingedAgentIds: new Set(livePulses.filter((pulse) => isPinging(pulse, clock.nowMs)).map((pulse) => pulse.toAgentId)),
    isAnimating: livePulses.length > 0,
  };
}

const SESSION_STATES: ReadonlySet<string> = new Set(Object.values(STATES));

export function sessionStateOf(stateText: string | undefined): SessionState {
  return stateText !== undefined && SESSION_STATES.has(stateText) ? (stateText as SessionState) : STATES.DORMANT;
}
