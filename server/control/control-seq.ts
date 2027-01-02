import { DISPLAY_WIDE_TEXT_MIN_PROTOCOL, LINKED_HOME_HEADER, LINKED_HOME_PROTOCOL_HEADER } from '../../shared/contracts/machines.ts';
import type { ControlSocket } from '../backend/backend-websockets.ts';
import { stampSerializedControlFrameWithSeq } from '../core/control-replay-core.ts';
import type { ReplayLog } from '../core/control-replay-core.ts';

const LEGACY_DISPLAY_TEXT_CHARS = 240;
const LEGACY_DISPLAY_DETAIL_CHARS = 200;

interface SocketSeqState {
  rawSend: ControlSocket['send'];
  lastSentSeq: number;
  shouldClampLegacyDisplay: boolean;
}

const socketSeqStateBySocket = new WeakMap<ControlSocket, SocketSeqState>();

function isLegacyDisplayHomeHeaders(headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
  if (headers[LINKED_HOME_HEADER] === undefined) return false;
  const rawProtocol = headers[LINKED_HOME_PROTOCOL_HEADER];
  const protocolValue = Array.isArray(rawProtocol) ? rawProtocol[0] : rawProtocol;
  const parsed = Number(protocolValue);
  return !Number.isFinite(parsed) || parsed < DISPLAY_WIDE_TEXT_MIN_PROTOCOL;
}

function clampString(value: unknown, limit: number): unknown {
  return typeof value === 'string' && value.length > limit ? value.slice(0, limit) : value;
}

function clampDetailItems(items: unknown): unknown {
  if (!Array.isArray(items)) return items;
  const list = items as unknown[];
  let nextItems: unknown[] | null = null;
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (typeof item !== 'object' || item === null || !('detail' in item)) continue;
    const record = item as Record<string, unknown>;
    const clamped = clampString(record.detail, LEGACY_DISPLAY_DETAIL_CHARS);
    if (clamped === record.detail) continue;
    nextItems ??= [...list];
    nextItems[index] = { ...record, detail: clamped };
  }
  return nextItems ?? items;
}

function clampTableRows(rows: unknown): unknown {
  if (!Array.isArray(rows)) return rows;
  const list = rows as unknown[];
  let nextRows: unknown[] | null = null;
  for (let index = 0; index < list.length; index += 1) {
    const row = list[index];
    const clamped = clampDetailItems(row);
    if (clamped === row) continue;
    nextRows ??= [...list];
    nextRows[index] = clamped;
  }
  return nextRows ?? rows;
}

const DETAIL_LIST_KEY_BY_TYPE: Readonly<Record<string, string>> = Object.freeze({
  flow: 'nodes',
  tree: 'nodes',
  timeline: 'events',
  choices: 'options',
  checklist: 'items',
});

function clampDisplayElement(element: unknown): unknown {
  if (typeof element !== 'object' || element === null) return element;
  const record = element as Record<string, unknown>;
  const elementType = record.type;
  if (elementType === 'text' || elementType === 'callout') {
    const clamped = clampString(record.text, LEGACY_DISPLAY_TEXT_CHARS);
    return clamped === record.text ? element : { ...record, text: clamped };
  }
  if (elementType === 'table') {
    const clamped = clampTableRows(record.rows);
    return clamped === record.rows ? element : { ...record, rows: clamped };
  }
  const listKey = typeof elementType === 'string' ? DETAIL_LIST_KEY_BY_TYPE[elementType] : undefined;
  if (listKey === undefined) return element;
  const clamped = clampDetailItems(record[listKey]);
  return clamped === record[listKey] ? element : { ...record, [listKey]: clamped };
}

function clampDisplayState(state: unknown): unknown {
  if (typeof state !== 'object' || state === null) return state;
  const stateRecord = state as Record<string, unknown>;
  const display = stateRecord.display;
  if (typeof display !== 'object' || display === null) return state;
  const displayRecord = display as Record<string, unknown>;
  const elements = displayRecord.elements;
  if (typeof elements !== 'object' || elements === null) return state;
  const entries = Object.entries(elements as Record<string, unknown>);
  let nextElements: Record<string, unknown> | null = null;
  for (const [elementId, element] of entries) {
    const clamped = clampDisplayElement(element);
    if (clamped === element) continue;
    nextElements ??= { ...(elements as Record<string, unknown>) };
    nextElements[elementId] = clamped;
  }
  return nextElements === null ? state : { ...stateRecord, display: { ...displayRecord, elements: nextElements } };
}

function clampLegacyDisplayPayload(payload: string): string {
  if (!payload.includes('"session-displays-')) return payload;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return payload;
  }
  if (typeof parsed !== 'object' || parsed === null) return payload;
  const frame = parsed as Record<string, unknown>;
  if (frame.type === 'session-displays-changed') {
    const clamped = clampDisplayState(frame);
    return clamped === frame ? payload : JSON.stringify(clamped);
  }
  if (frame.type === 'session-displays-snapshot' && typeof frame.sessions === 'object' && frame.sessions !== null) {
    const sessions = frame.sessions as Record<string, unknown>;
    let nextSessions: Record<string, unknown> | null = null;
    for (const [sessionId, sessionState] of Object.entries(sessions)) {
      const clamped = clampDisplayState(sessionState);
      if (clamped === sessionState) continue;
      nextSessions ??= { ...sessions };
      nextSessions[sessionId] = clamped;
    }
    return nextSessions === null ? payload : JSON.stringify({ ...frame, sessions: nextSessions });
  }
  return payload;
}

function attachControlSeq(socket: ControlSocket, replayLog: ReplayLog, { shouldClampLegacyDisplay = false }: { shouldClampLegacyDisplay?: boolean } = {}): void {
  if (socketSeqStateBySocket.has(socket)) return;
  const state: SocketSeqState = { rawSend: socket.send.bind(socket), lastSentSeq: 0, shouldClampLegacyDisplay };
  socketSeqStateBySocket.set(socket, state);
  socket.send = ((outgoingFrame: unknown, callback?: (error?: Error) => void) => {
    if (typeof outgoingFrame !== 'string') {
      state.rawSend(outgoingFrame as Parameters<ControlSocket['send']>[0], callback);
      return;
    }
    const { frame, seq } = stampSerializedControlFrameWithSeq(outgoingFrame, replayLog);
    if (seq !== null) state.lastSentSeq = seq;
    state.rawSend(state.shouldClampLegacyDisplay ? clampLegacyDisplayPayload(frame) : frame, callback);
  }) as ControlSocket['send'];
}

function sendStampedControlFrame(socket: ControlSocket, payload: string, seq: number, callback?: (error?: Error) => void): void {
  const state = socketSeqStateBySocket.get(socket);
  if (state) {
    state.lastSentSeq = seq;
    state.rawSend(state.shouldClampLegacyDisplay ? clampLegacyDisplayPayload(payload) : payload, callback);
    return;
  }
  socket.send(payload, callback);
}

function lastSentSeqOf(socket: ControlSocket): number {
  return socketSeqStateBySocket.get(socket)?.lastSentSeq ?? 0;
}

export { attachControlSeq, clampLegacyDisplayPayload, isLegacyDisplayHomeHeaders, lastSentSeqOf, sendStampedControlFrame };
