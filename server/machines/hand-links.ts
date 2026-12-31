import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { z } from 'zod';

import { HAND_LINK_MIN_PROTOCOL, HAND_LINK_WIRE_PROFILE, LINKED_MACHINES_MAX, MACHINE_CHILDREN_ROUTE, MACHINE_CHILD_SYNC_SUFFIX, MACHINE_FRAME_MAX_BYTES, MACHINE_LINK_PROTOCOL_VERSION, WIP_BUNDLE_MAX_BYTES } from '../../shared/contracts/machines.ts';
import type { HandRefusalCode, HandWireFrame, MachineChildFrame, MachineEntry, MachineFeedFrame, MachineView, MachineViewEntry } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from '../core/open-launch-core.ts';
import { createHeartbeat } from '../ws-heartbeat.ts';
import { handEntryFromHello, parseHandWireFrame, truncateUtf8Bytes, withoutForeignHandRows } from './core/hand-link-core.ts';
import { INITIAL_MACHINE_LINK_STATUS, isOverSessionLimit, nextMachineLinkStatus, protocolCompatibilityOf, withoutControlCharacters } from './core/machine-link-core.ts';
import type { MachineLinkStatus } from './core/machine-link-core.ts';
import { sendHandFrameWithCallback, streamBundleChunks } from './hand-chunk-upload.ts';
import type { MachineAnswer } from './machine-client.ts';

const HAND_DISCONNECT_GRACE_MS = 60_000;
const CLOSE_TERMINATE_GRACE_MS = 250;
const WS_CLOSE_REASON_MAX_BYTES = 123;
const HAND_PROTOCOL_RANGE = Object.freeze({ protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: HAND_LINK_MIN_PROTOCOL });

interface HandLinksEvents {
  change: [view: MachineView, frame: MachineFeedFrame | null];
  childFrame: [machineId: string, frame: MachineChildFrame];
  removed: [machineId: string];
  trustChanged: [];
}

interface PendingHandRpc {
  resolve: (answer: MachineAnswer<unknown>) => void;
  timer: TimerHandle;
  replySchema: z.ZodType<unknown>;
  onCancel?: () => void;
}

interface SocketCloseGuard {
  isClosing: boolean;
  closeSocket: (code: number, reason: string, finalFrame?: HandWireFrame) => void;
}

interface ConnectedHand {
  readonly machineId: string;
  readonly deviceId: string;
  readonly entry: MachineViewEntry;
  socket: WebSocket | null;
  socketGuard: SocketCloseGuard | null;
  disconnectTimer: TimerHandle | null;
  readonly localAgents: readonly string[];
  readonly localLoginAgents?: readonly string[];
  status: MachineLinkStatus;
  readonly pendingRpcs: Map<string, PendingHandRpc>;
}

interface HandLinksOptions {
  homeId: () => string;
  ownBuild: string;
  isDeviceTrusted: (deviceId: string) => boolean;
  isConfiguredMachine: (machineId: string, name: string) => boolean;
  outboundCount: () => number;
  disconnectGraceMs?: number;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  logger?: Pick<Console, 'warn'>;
}

interface HandLinksState {
  readonly events: EventEmitter<HandLinksEvents>;
  readonly handByMachineId: Map<string, ConnectedHand>;
  readonly handByDeviceId: Map<string, ConnectedHand>;
  readonly deviceIdBySocket: Map<WebSocket, string>;
  readonly homeId: () => string;
  readonly ownBuild: string;
  readonly isDeviceTrusted: (deviceId: string) => boolean;
  readonly isConfiguredMachine: (machineId: string, name: string) => boolean;
  readonly outboundCount: () => number;
  readonly disconnectGraceMs: number;
  readonly setTimeoutFn: SetTimeoutFn;
  readonly clearTimeoutFn: ClearTimeoutFn;
  readonly logger: Pick<Console, 'warn'>;
  isStopped: boolean;
}

interface HandUploadRequest<Reply> {
  machineId: string;
  childId: string;
  filePath: string;
  sizeBytes: number;
  timeoutMs: number;
  replySchema: z.ZodType<Reply>;
}

function sendHandFrame(socket: WebSocket, frame: HandWireFrame): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(frame));
  return true;
}

function createSocketCloseGuard(state: HandLinksState, socket: WebSocket): SocketCloseGuard {
  const guard: SocketCloseGuard = {
    isClosing: false,
    closeSocket: (code: number, reason: string, finalFrame?: HandWireFrame): void => {
      if (guard.isClosing) return;
      guard.isClosing = true;
      socket.removeAllListeners('message');
      if (finalFrame !== undefined) sendHandFrame(socket, finalFrame);
      const cleanReason = truncateUtf8Bytes(withoutControlCharacters(reason), WS_CLOSE_REASON_MAX_BYTES);
      if (socket.readyState === WebSocket.OPEN) socket.close(code, cleanReason);
      const terminateTimer = unrefTimer(state.setTimeoutFn(() => {
        if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      }, CLOSE_TERMINATE_GRACE_MS));
      socket.once('close', () => { state.clearTimeoutFn(terminateTimer); });
    },
  };
  return guard;
}

function refuseAndClose(guard: SocketCloseGuard, status: number, reasonCode: HandRefusalCode, reason: string): void {
  const cleanReason = withoutControlCharacters(reason).slice(0, 400);
  guard.closeSocket(1008, cleanReason, { type: 'hello-refused', status, reasonCode, reason: cleanReason });
}

function viewOfHand(hand: ConnectedHand): MachineView {
  return {
    entry: hand.entry, ...hand.status, localAgents: [...hand.localAgents],
    ...(hand.localLoginAgents === undefined ? {} : { localLoginAgents: [...hand.localLoginAgents] }),
  };
}

function rejectPendingRpcs(hand: ConnectedHand): void {
  for (const [rpcId, pending] of hand.pendingRpcs) {
    hand.pendingRpcs.delete(rpcId);
    pending.onCancel?.();
    pending.resolve({ kind: 'unanswered' });
  }
}

function findHandCollision(state: HandLinksState, entry: MachineViewEntry, deviceId: string): { status: number; reasonCode: HandRefusalCode; reason: string } | null {
  if (state.isConfiguredMachine(entry.id, entry.name)) {
    return { status: 409, reasonCode: 'name-collision', reason: `a configured machine already uses ${entry.name}` };
  }
  const loweredName = entry.name.toLowerCase();
  for (const existing of state.handByMachineId.values()) {
    const isSameIdentity = existing.machineId === entry.id || existing.entry.name.toLowerCase() === loweredName;
    if (isSameIdentity && existing.deviceId !== deviceId) {
      return { status: 409, reasonCode: 'name-collision', reason: `another paired device already dialed in as ${existing.entry.name}` };
    }
  }
  const isReplacingExistingSlot = state.handByDeviceId.has(deviceId);
  if (!isReplacingExistingSlot && state.outboundCount() + state.handByMachineId.size >= LINKED_MACHINES_MAX) {
    return { status: 429, reasonCode: 'capacity-full', reason: `${LINKED_MACHINES_MAX} machines are already linked` };
  }
  return null;
}

function permanentlyRemoveHand(state: HandLinksState, hand: ConnectedHand, shouldEmitRemoved: boolean): void {
  if (hand.disconnectTimer !== null) { state.clearTimeoutFn(hand.disconnectTimer); hand.disconnectTimer = null; }
  rejectPendingRpcs(hand);
  if (state.handByMachineId.get(hand.machineId) !== hand) return;
  state.handByMachineId.delete(hand.machineId);
  if (state.handByDeviceId.get(hand.deviceId) === hand) state.handByDeviceId.delete(hand.deviceId);
  if (shouldEmitRemoved) state.events.emit('removed', hand.machineId);
}

function disconnectHandTemporarily(state: HandLinksState, hand: ConnectedHand): void {
  rejectPendingRpcs(hand);
  if (state.handByMachineId.get(hand.machineId) !== hand) return;
  hand.socket = null;
  hand.socketGuard = null;
  hand.status = nextMachineLinkStatus(hand.status, {
    type: 'feed-closed', problem: 'dropped the link. Waiting for it to reconnect.', reasonCode: null,
  });
  state.events.emit('change', viewOfHand(hand), null);
  if (hand.disconnectTimer !== null) state.clearTimeoutFn(hand.disconnectTimer);
  hand.disconnectTimer = unrefTimer(state.setTimeoutFn(() => {
    hand.disconnectTimer = null;
    permanentlyRemoveHand(state, hand, true);
  }, state.disconnectGraceMs));
}

function replacePreviousDeviceHand(state: HandLinksState, deviceId: string, nextMachineId: string): void {
  const previous = state.handByDeviceId.get(deviceId);
  if (previous === undefined) return;
  if (previous.disconnectTimer !== null) { state.clearTimeoutFn(previous.disconnectTimer); previous.disconnectTimer = null; }
  state.handByDeviceId.delete(deviceId);
  if (previous.machineId !== nextMachineId && state.handByMachineId.get(previous.machineId) === previous) {
    state.handByMachineId.delete(previous.machineId);
    state.events.emit('removed', previous.machineId);
  }
  rejectPendingRpcs(previous);
  const previousGuard = previous.socketGuard;
  previous.socket = null;
  previous.socketGuard = null;
  const reason = 'replaced by newer connection from same device';
  previousGuard?.closeSocket(HAND_LINK_WIRE_PROFILE.replacedCloseCode, reason, { type: 'replaced', reason });
}

function registerConnectedHand(
  state: HandLinksState,
  socket: WebSocket,
  guard: SocketCloseGuard,
  deviceId: string,
  hello: Extract<HandWireFrame, { type: 'hello' }>,
): ConnectedHand | null {
  const entry = handEntryFromHello(hello.name);
  if (entry === null) { refuseAndClose(guard, 400, 'invalid-hello', 'machine name is invalid'); return null; }
  const compatibility = protocolCompatibilityOf(
    { protocol: hello.protocol, minProtocol: hello.minProtocol ?? hello.info.minProtocol, build: hello.build },
    state.ownBuild,
    HAND_PROTOCOL_RANGE,
  );
  if (compatibility.kind === 'incompatible') { refuseAndClose(guard, 409, 'protocol-mismatch', compatibility.problem); return null; }
  const infoCompatibility = protocolCompatibilityOf(hello.info, state.ownBuild, HAND_PROTOCOL_RANGE);
  if (infoCompatibility.kind === 'incompatible' || hello.info.protocol !== hello.protocol) {
    const problem = infoCompatibility.kind === 'incompatible' ? infoCompatibility.problem : 'advertised conflicting link protocol versions in hello';
    refuseAndClose(guard, 409, 'protocol-mismatch', problem);
    return null;
  }
  const collision = findHandCollision(state, entry, deviceId);
  if (collision !== null) { refuseAndClose(guard, collision.status, collision.reasonCode, collision.reason); return null; }
  replacePreviousDeviceHand(state, deviceId, entry.id);
  const hand: ConnectedHand = {
    machineId: entry.id, deviceId, entry, socket, socketGuard: guard, disconnectTimer: null,
    localAgents: [...new Set(hello.localAgents)],
    ...(hello.localLoginAgents === undefined ? {} : { localLoginAgents: [...new Set(hello.localLoginAgents)] }),
    status: { ...INITIAL_MACHINE_LINK_STATUS, info: hello.info },
    pendingRpcs: new Map(),
  };
  state.handByMachineId.set(entry.id, hand);
  state.handByDeviceId.set(deviceId, hand);
  sendHandFrame(socket, {
    type: 'hello-ack', homeId: state.homeId(), machineId: entry.id, deviceId,
    protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: HAND_LINK_MIN_PROTOCOL,
  });
  state.events.emit('change', viewOfHand(hand), null);
  return hand;
}

function applyInboundHandFrame(state: HandLinksState, hand: ConnectedHand, socket: WebSocket, guard: SocketCloseGuard, frame: HandWireFrame): void {
  if (state.handByMachineId.get(hand.machineId) !== hand || hand.socket !== socket) {
    guard.closeSocket(1008, 'stale hand socket');
    return;
  }
  if (frame.type === 'feed') {
    const cleaned = withoutForeignHandRows(frame.frame);
    if (cleaned.info !== undefined && protocolCompatibilityOf(cleaned.info, state.ownBuild, HAND_PROTOCOL_RANGE).kind === 'incompatible') {
      guard.closeSocket(1008, 'incompatible protocol in feed');
      return;
    }
    const nextStatus = nextMachineLinkStatus(hand.status, { type: 'frame-received', frame: cleaned });
    if (isOverSessionLimit(nextStatus)) { guard.closeSocket(1008, 'session limit exceeded'); return; }
    hand.status = nextStatus;
    state.events.emit('change', viewOfHand(hand), cleaned);
    return;
  }
  if (frame.type === 'child-frame') { state.events.emit('childFrame', hand.machineId, frame.frame); return; }
  if (frame.type === 'rpc-reply') {
    const pending = hand.pendingRpcs.get(frame.id);
    if (pending === undefined) return;
    hand.pendingRpcs.delete(frame.id);
    state.clearTimeoutFn(pending.timer);
    pending.onCancel?.();
    const parsed = pending.replySchema.safeParse(frame.body);
    pending.resolve(parsed.success ? { kind: 'answered', status: frame.status, reply: parsed.data } : { kind: 'unanswered' });
    return;
  }
  guard.closeSocket(1008, 'unexpected frame from hand');
}

function attachHandSocket(state: HandLinksState, socket: WebSocket, deviceId: string): void {
  let hand: ConnectedHand | null = null;
  const guard = createSocketCloseGuard(state, socket);
  state.deviceIdBySocket.set(socket, deviceId);
  const helloDeadline = unrefTimer(state.setTimeoutFn(() => {
    if (hand === null) guard.closeSocket(1008, 'hello timed out');
  }, LAUNCH_PROBE_TIMEOUT_MS));

  socket.on('message', (rawBytes) => {
    if (guard.isClosing || socket.readyState !== WebSocket.OPEN || state.isStopped || !state.isDeviceTrusted(deviceId)) {
      socket.terminate();
      return;
    }
    const frame = parseHandWireFrame(String(rawBytes));
    if (frame === null) { guard.closeSocket(1008, 'invalid hand frame'); return; }
    if (hand === null) {
      if (frame.type !== 'hello') { refuseAndClose(guard, 400, 'invalid-hello', 'expected hello frame first'); return; }
      state.clearTimeoutFn(helloDeadline);
      hand = registerConnectedHand(state, socket, guard, deviceId, frame);
      return;
    }
    applyInboundHandFrame(state, hand, socket, guard, frame);
  });
  socket.on('error', (socketError) => {
    state.logger.warn(`[hand-links] socket error for device ${deviceId}: ${errorMessage(socketError)}`);
    socket.terminate();
  });
  socket.once('close', () => {
    state.deviceIdBySocket.delete(socket);
    state.clearTimeoutFn(helloDeadline);
    if (hand === null || state.isStopped || hand.socket !== socket) return;
    if (!state.isDeviceTrusted(hand.deviceId)) { permanentlyRemoveHand(state, hand, true); return; }
    disconnectHandTemporarily(state, hand);
  });
}

function beginPendingRpc<Reply>(
  state: HandLinksState,
  hand: ConnectedHand,
  { timeoutMs, replySchema, onCancel }: { timeoutMs: number; replySchema: z.ZodType<Reply>; onCancel?: () => void },
): { rpcId: string; socket: WebSocket; promise: Promise<MachineAnswer<Reply>>; cancel: () => void } | null {
  const socket = hand.socket;
  if (socket === null || !state.isDeviceTrusted(hand.deviceId) || socket.readyState !== WebSocket.OPEN) return null;
  if (hand.pendingRpcs.size >= HAND_LINK_WIRE_PROFILE.maxInFlightRpcs) return null;
  const rpcId = crypto.randomUUID();
  let resolveAnswer: (answer: MachineAnswer<Reply>) => void = () => {};
  const promise = new Promise<MachineAnswer<Reply>>((resolve) => { resolveAnswer = resolve; });
  const timer = unrefTimer(state.setTimeoutFn(() => {
    if (!hand.pendingRpcs.delete(rpcId)) return;
    onCancel?.();
    resolveAnswer({ kind: 'unanswered' });
  }, timeoutMs));
  hand.pendingRpcs.set(rpcId, {
    resolve: (answer) => { state.clearTimeoutFn(timer); resolveAnswer(answer as MachineAnswer<Reply>); },
    timer, replySchema, onCancel,
  });
  const cancel = (): void => {
    if (!hand.pendingRpcs.delete(rpcId)) return;
    state.clearTimeoutFn(timer);
    onCancel?.();
    resolveAnswer({ kind: 'unanswered' });
  };
  return { rpcId, socket, promise, cancel };
}

async function askConnectedHand<Reply>(
  state: HandLinksState,
  machineId: string,
  route: string,
  body: object,
  { timeoutMs, replySchema }: { timeoutMs: number; replySchema: z.ZodType<Reply> },
): Promise<MachineAnswer<Reply>> {
  const hand = state.handByMachineId.get(machineId);
  if (hand === undefined) return { kind: 'unanswered' };
  const started = beginPendingRpc(state, hand, { timeoutMs, replySchema });
  if (started === null) return { kind: 'unanswered' };
  if (!sendHandFrame(started.socket, { type: 'rpc-request', id: started.rpcId, route, body })) {
    started.cancel();
    return { kind: 'unanswered' };
  }
  return started.promise;
}

async function uploadBundleToConnectedHand<Reply>(state: HandLinksState, upload: HandUploadRequest<Reply>): Promise<MachineAnswer<Reply>> {
  const hand = state.handByMachineId.get(upload.machineId);
  if (hand === undefined || upload.sizeBytes <= 0 || upload.sizeBytes > WIP_BUNDLE_MAX_BYTES) return { kind: 'unanswered' };
  const abortController = new AbortController();
  const started = beginPendingRpc(state, hand, {
    timeoutMs: upload.timeoutMs, replySchema: upload.replySchema, onCancel: () => abortController.abort(),
  });
  if (started === null) return { kind: 'unanswered' };
  const route = `${MACHINE_CHILDREN_ROUTE}/${upload.childId}${MACHINE_CHILD_SYNC_SUFFIX}`;
  const isHeadSent = await sendHandFrameWithCallback(
    started.socket,
    { type: 'rpc-request', id: started.rpcId, route, body: {}, hasChunks: true, expectedBytes: upload.sizeBytes },
    abortController.signal,
  );
  if (!isHeadSent || !(await streamBundleChunks(started.socket, started.rpcId, upload.filePath, abortController.signal))) {
    started.cancel();
    return started.promise;
  }
  return started.promise;
}

function findHandByNameOrId(handByMachineId: ReadonlyMap<string, ConnectedHand>, nameOrId: string): { machineId: string; name: string; deviceId: string } | null {
  const lowered = nameOrId.toLowerCase();
  for (const hand of handByMachineId.values()) {
    if (hand.machineId === nameOrId || hand.entry.name.toLowerCase() === lowered) {
      return { machineId: hand.machineId, name: hand.entry.name, deviceId: hand.deviceId };
    }
  }
  return null;
}

function evictHand(state: HandLinksState, hand: ConnectedHand, reason: string): void {
  const guard = hand.socketGuard;
  hand.socket = null;
  hand.socketGuard = null;
  guard?.closeSocket(1008, reason);
  permanentlyRemoveHand(state, hand, true);
}

function reconcileConfiguredHands(state: HandLinksState, configured: readonly MachineEntry[]): void {
  const configuredIds = new Set(configured.map((entry) => entry.id));
  const configuredNames = new Set(configured.map((entry) => entry.name.toLowerCase()));
  for (const hand of [...state.handByMachineId.values()]) {
    if (configuredIds.has(hand.machineId) || configuredNames.has(hand.entry.name.toLowerCase())) {
      evictHand(state, hand, 'machine name taken by configured machine');
    }
  }
  while (configured.length + state.handByMachineId.size > LINKED_MACHINES_MAX) {
    const oldest = [...state.handByMachineId.values()].at(-1);
    if (oldest === undefined) break;
    evictHand(state, oldest, 'linked machine limit reached');
  }
}

function closeUntrustedHands(state: HandLinksState): void {
  for (const [ws, deviceId] of [...state.deviceIdBySocket]) {
    if (state.isDeviceTrusted(deviceId)) continue;
    ws.removeAllListeners('message');
    ws.terminate();
  }
  for (const hand of [...state.handByMachineId.values()]) {
    if (state.isDeviceTrusted(hand.deviceId)) continue;
    hand.socket = null;
    hand.socketGuard = null;
    permanentlyRemoveHand(state, hand, true);
  }
  state.events.emit('trustChanged');
}

function stopHandLinksState(state: HandLinksState, heartbeat: ReturnType<typeof createHeartbeat>, handServer: WebSocketServer): void {
  state.isStopped = true;
  heartbeat.stop();
  for (const ws of [...state.deviceIdBySocket.keys()]) { ws.removeAllListeners('message'); ws.terminate(); }
  state.deviceIdBySocket.clear();
  for (const hand of [...state.handByMachineId.values()]) {
    hand.socket = null;
    hand.socketGuard = null;
    permanentlyRemoveHand(state, hand, false);
  }
  handServer.close();
}

function createHandLinks(options: HandLinksOptions) {
  const handServer = new WebSocketServer({ noServer: true, maxPayload: MACHINE_FRAME_MAX_BYTES });
  const heartbeat = createHeartbeat({ servers: [handServer] });
  const state: HandLinksState = {
    events: new EventEmitter<HandLinksEvents>(),
    handByMachineId: new Map(),
    handByDeviceId: new Map(),
    deviceIdBySocket: new Map(),
    homeId: options.homeId,
    ownBuild: options.ownBuild,
    isDeviceTrusted: options.isDeviceTrusted,
    isConfiguredMachine: options.isConfiguredMachine,
    outboundCount: options.outboundCount,
    disconnectGraceMs: options.disconnectGraceMs ?? HAND_DISCONNECT_GRACE_MS,
    setTimeoutFn: options.setTimeoutFn ?? DEFAULT_TIMER_FNS.setTimeoutFn,
    clearTimeoutFn: options.clearTimeoutFn ?? DEFAULT_TIMER_FNS.clearTimeoutFn,
    logger: options.logger ?? console,
    isStopped: false,
  };

  return {
    events: state.events,
    acceptHand: (request: IncomingMessage, socket: Duplex, head: Buffer, deviceId: string): void => {
      if (state.isStopped || deviceId === '' || !state.isDeviceTrusted(deviceId)) { socket.destroy(); return; }
      handServer.handleUpgrade(request, socket, head, (ws) => {
        heartbeat.track(ws);
        heartbeat.start();
        attachHandSocket(state, ws, deviceId);
      });
    },
    ask: <Reply>(machineId: string, route: string, body: object, timeoutMs: number, replySchema: z.ZodType<Reply>) =>
      askConnectedHand(state, machineId, route, body, { timeoutMs, replySchema }),
    uploadBundle: <Reply>(upload: HandUploadRequest<Reply>) => uploadBundleToConnectedHand(state, upload),
    closeUntrusted: (): void => closeUntrustedHands(state),
    reconcileConfigured: (configured: readonly MachineEntry[]): void => reconcileConfiguredHands(state, configured),
    hasHand: (machineId: string): boolean => state.handByMachineId.has(machineId),
    deviceIdOf: (machineId: string): string | null => state.handByMachineId.get(machineId)?.deviceId ?? null,
    localAgentsOf: (machineId: string): readonly string[] | null => state.handByMachineId.get(machineId)?.localAgents ?? null,
    localLoginAgentsOf: (machineId: string): readonly string[] | null => state.handByMachineId.get(machineId)?.localLoginAgents ?? null,
    handByNameOrId: (nameOrId: string) => findHandByNameOrId(state.handByMachineId, nameOrId),
    hasNameOrId: (machineId: string, name: string): boolean => findHandByNameOrId(state.handByMachineId, machineId) !== null || findHandByNameOrId(state.handByMachineId, name) !== null,
    count: (): number => state.handByMachineId.size,
    views: (): MachineView[] => [...state.handByMachineId.values()].map(viewOfHand),
    stop: (): void => stopHandLinksState(state, heartbeat, handServer),
  };
}

type HandLinks = ReturnType<typeof createHandLinks>;

export { createHandLinks };
export type { HandLinks };
