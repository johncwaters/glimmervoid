import WebSocket from 'ws';
import { z } from 'zod';

import { nextBackoffMs } from '../../shared/backoff.ts';
import {
  HAND_LINK_MIN_PROTOCOL,
  HAND_LINK_WIRE_PROFILE,
  MACHINE_FRAME_MAX_BYTES,
  MACHINE_FRAME_MAX_FRAGMENTS,
  MACHINE_LINK_PROTOCOL_VERSION,
  MachineSpawnRequest,
} from '../../shared/contracts/machines.ts';
import type { HandWireFrame, MachineChildFrame, MachineChildReply, MachineFeedFrame, MachineInfo } from '../../shared/contracts/machines.ts';
import { errorMessage } from '../../shared/text.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import type { HomeChildren } from '../agent-api/home-children.ts';
import { HAND_LINKS_FILENAME } from '../core/glimmervoid-state-core.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from '../core/open-launch-core.ts';
import { createHeartbeat } from '../ws-heartbeat.ts';
import { dispatchChildVerb } from './child-routes.ts';
import { createConfigOwnedStore } from './config-owned-store.ts';
import { configOwnedKeys } from './core/config-owned-keys.ts';
import {
  handCredentialKey,
  handEntryFromHello,
  handPairingTokenOf,
  handWebSocketUrlOf,
  nextHandLinkPhase,
  normalizeHomeOrigin,
  parseHandRpcTarget,
  parseHandWireFrame,
} from './core/hand-link-core.ts';
import type { HandLinkPhase, HandLinkTransitionEvent } from './core/hand-link-core.ts';
import { createChunkUploadTracker, logUploadError } from './hand-chunk-upload.ts';
import { createFeedBroadcast } from './link-endpoint.ts';
import type { ChildNewsSource, MachineFacts } from './link-endpoint.ts';
import type { SessionListing } from './core/session-summary-core.ts';
import type { LinkedHome } from './linked-home-requests.ts';
import { checkMachineInfo, cookieHeaderOf, redeemPairing } from './machine-client.ts';

const HAND_RECONNECT_BACKOFF = { baseMs: 500, maxMs: 30_000, jitter: 'half' } as const;
const HandCredentialRecord = z.strictObject({ deviceCookie: z.string().min(1), deviceId: z.string().min(1).optional() });
type HandStore = ReturnType<typeof createConfigOwnedStore<z.infer<typeof HandCredentialRecord>>>;
type HandHomeChildren = Pick<HomeChildren, 'reserveSyncSlot' | 'spawn' | 'send' | 'answer' | 'close'>;

interface HandClientOptions {
  name: string;
  homeUrl: string;
  pairingLink?: string | null;
  isEphemeral?: boolean;
  configPath: string;
  build: string;
  readMachineInfo: () => Promise<MachineInfo>;
  listSummaries: () => SessionListing;
  machineFacts: () => MachineFacts;
  savedConfigSettled: () => Promise<unknown>;
  homeChildren: () => HandHomeChildren | null;
  childNews: ChildNewsSource;
  localAgents: () => Promise<string[]> | string[];
  localLoginAgents?: () => Promise<string[]> | string[];
  onStateChange?: (phase: HandLinkPhase, detail?: string) => void;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  logger?: Pick<Console, 'warn'>;
}

interface ResolvedHandCredential {
  homeOrigin: string;
  deviceCookie: string;
  deviceId: string | null;
  rememberDeviceId: (deviceId: string) => void;
  forget: () => void;
}

interface HandClientRuntime {
  options: HandClientOptions;
  setTimeoutFn: SetTimeoutFn;
  clearTimeoutFn: ClearTimeoutFn;
  logger: Pick<Console, 'warn'>;
  uploads: ReturnType<typeof createChunkUploadTracker>;
  broadcast: ReturnType<typeof createFeedBroadcast>;
  sockets: Set<WebSocket>;
  heartbeat: ReturnType<typeof createHeartbeat>;
  phase: HandLinkPhase;
  activeSocket: WebSocket | null;
  linkedHome: LinkedHome | null;
  reconnectTimer: TimerHandle | null;
  helloAckTimer: TimerHandle | null;
  reconnectAttempt: number;
  credential: ResolvedHandCredential | null;
  isSettled: boolean;
  doneResolve: (outcome: { reason: string; exitCode: number }) => void;
  dialAction: () => void;
}

function sendHandWireFrame(socket: WebSocket | null, frame: HandWireFrame): void {
  if (socket === null || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify(frame));
}

function readSavedHandDeviceIds(configPath: string): ReadonlySet<string> {
  const store = createConfigOwnedStore({ configPath, stateName: HAND_LINKS_FILENAME, recordSchema: HandCredentialRecord });
  const records = store.readSync();
  if (records === null) return new Set();
  const { isOwnKey } = configOwnedKeys(configPath);
  const deviceIds = new Set<string>();
  for (const [key, record] of Object.entries(records)) {
    if (isOwnKey(key) && record.deviceId !== undefined) deviceIds.add(record.deviceId);
  }
  return deviceIds;
}

function makeResolvedCredential(store: HandStore | null, key: string, homeOrigin: string, deviceCookie: string, savedDeviceId: string | null): ResolvedHandCredential {
  let knownDeviceId = savedDeviceId;
  return {
    homeOrigin, deviceCookie, deviceId: savedDeviceId,
    forget: () => { store?.forget(key); },
    rememberDeviceId: (deviceId: string) => {
      if (knownDeviceId === deviceId) return;
      knownDeviceId = deviceId;
      store?.save(key, { deviceCookie, deviceId });
    },
  };
}

function homeHandProtocolRefusal(infoCheck: Awaited<ReturnType<typeof checkMachineInfo>>): string | null {
  if (infoCheck.kind !== 'ready') return null;
  if (infoCheck.version.protocol >= HAND_LINK_MIN_PROTOCOL) return null;
  return `home runs Glimmervoid ${infoCheck.version.build} (link protocol ${infoCheck.version.protocol}) and needs an update to protocol ${HAND_LINK_MIN_PROTOCOL} to accept dialed-in hands`;
}

async function redeemHandCookie(
  store: HandStore | null,
  { homeOrigin, key, pairingLink, build }: { homeOrigin: string; key: string; pairingLink: string; build: string },
): Promise<{ ok: true; credential: ResolvedHandCredential } | { ok: false; error: string }> {
  const token = handPairingTokenOf(pairingLink);
  if (token === null) return { ok: false, error: 'That is not a valid pairing link. Run glimmervoid pair on the home machine.' };
  if (store !== null && (await store.read()) === null) return { ok: false, error: `could not read saved hand credentials from ${store.filePath}` };
  const redeemed = await redeemPairing(homeOrigin, token);
  if (!redeemed.ok) return { ok: false, error: `home ${redeemed.problem}` };
  const infoCheck = await checkMachineInfo(homeOrigin, redeemed.deviceCookie, build);
  if (infoCheck.kind === 'version-refused') return { ok: false, error: `home ${infoCheck.problem}` };
  const handProtocolProblem = homeHandProtocolRefusal(infoCheck);
  if (handProtocolProblem !== null) return { ok: false, error: handProtocolProblem };
  if (infoCheck.kind === 'failed' && infoCheck.reasonCode !== null) return { ok: false, error: `home ${infoCheck.problem}` };
  if (store !== null && !store.save(key, { deviceCookie: redeemed.deviceCookie })) {
    return { ok: false, error: `could not save hand credential to ${store.filePath}` };
  }
  return { ok: true, credential: makeResolvedCredential(store, key, homeOrigin, redeemed.deviceCookie, null) };
}

async function resolveHandCookie(
  options: Pick<HandClientOptions, 'name' | 'homeUrl' | 'pairingLink' | 'isEphemeral' | 'configPath' | 'build'>,
): Promise<{ ok: true; credential: ResolvedHandCredential } | { ok: false; error: string }> {
  if (handEntryFromHello(options.name) === null) {
    return { ok: false, error: 'A machine name is 1 to 40 printable characters with at least one letter or digit from a to z or 0 to 9' };
  }
  const homeOrigin = normalizeHomeOrigin(options.homeUrl);
  if (homeOrigin === null) return { ok: false, error: `${options.homeUrl} is not a valid home URL` };
  const store = options.isEphemeral === true ? null : createConfigOwnedStore({ configPath: options.configPath, stateName: HAND_LINKS_FILENAME, recordSchema: HandCredentialRecord });
  const key = handCredentialKey(homeOrigin, options.name);
  if (options.pairingLink) return redeemHandCookie(store, { homeOrigin, key, pairingLink: options.pairingLink, build: options.build });
  if (store === null) return { ok: false, error: '--ephemeral requires a pairing link because no credential is stored on disk' };
  const saved = await store.read();
  if (saved === null) return { ok: false, error: `could not read saved hand credentials from ${store.filePath}` };
  const record = store.recordOf(saved, key);
  if (record === null) return { ok: false, error: `no saved pairing for ${options.name} at ${homeOrigin}; pass a pairing link from glimmervoid pair on home` };
  return { ok: true, credential: makeResolvedCredential(store, key, homeOrigin, record.deviceCookie, record.deviceId ?? null) };
}

async function dispatchChildRpc(
  children: HandHomeChildren,
  home: LinkedHome,
  request: Extract<HandWireFrame, { type: 'rpc-request' }>,
): Promise<{ status: number; body: MachineChildReply } | 'chunked'> {
  const target = parseHandRpcTarget(request.route);
  if (target === null) return { status: 404, body: { ok: false, error: 'route is not answered on a dialed-in hand' } };
  if (target.kind === 'sync') return 'chunked';
  if (target.kind === 'spawn') {
    const parsed = MachineSpawnRequest.safeParse(request.body);
    if (!parsed.success) return { status: 400, body: { ok: false, error: 'invalid spawn request' } };
    return children.spawn(home, parsed.data);
  }
  return dispatchChildVerb(children, home, target.childId, target.verb, request.body);
}

function transitionHandPhase(runtime: HandClientRuntime, event: HandLinkTransitionEvent, detail?: string): void {
  const next = nextHandLinkPhase(runtime.phase, event);
  if (next === runtime.phase) return;
  runtime.phase = next;
  runtime.options.onStateChange?.(runtime.phase, detail);
}

function clearHandTimers(runtime: HandClientRuntime): void {
  if (runtime.reconnectTimer !== null) { runtime.clearTimeoutFn(runtime.reconnectTimer); runtime.reconnectTimer = null; }
  if (runtime.helloAckTimer !== null) { runtime.clearTimeoutFn(runtime.helloAckTimer); runtime.helloAckTimer = null; }
}

function finishHandClient(runtime: HandClientRuntime, reason: string, exitCode: number): void {
  clearHandTimers(runtime);
  runtime.heartbeat.stop();
  if (runtime.phase === 'revoked' || runtime.phase === 'closed') runtime.credential = null;
  if (runtime.isSettled) return;
  runtime.isSettled = true;
  runtime.doneResolve({ reason, exitCode });
}

function scheduleHandReconnect(runtime: HandClientRuntime): void {
  if (runtime.isSettled || runtime.phase !== 'reconnecting') return;
  runtime.reconnectAttempt += 1;
  const delayMs = nextBackoffMs({ attempt: runtime.reconnectAttempt, ...HAND_RECONNECT_BACKOFF });
  runtime.reconnectTimer = unrefTimer(runtime.setTimeoutFn(() => {
    runtime.reconnectTimer = null;
    if (runtime.phase !== 'reconnecting') return;
    transitionHandPhase(runtime, 'backoff_elapsed');
    runtime.dialAction();
  }, delayMs));
}

function handleInboundRpcRequest(runtime: HandClientRuntime, socket: WebSocket, request: Extract<HandWireFrame, { type: 'rpc-request' }>): void {
  const reply = (status: number, body: MachineChildReply): void => {
    sendHandWireFrame(socket, { type: 'rpc-reply', id: request.id, status, body });
  };
  const children = runtime.options.homeChildren();
  if (runtime.linkedHome === null || children === null) {
    reply(503, { ok: false, error: 'hand is not ready yet' });
    return;
  }
  const home = runtime.linkedHome;
  const target = parseHandRpcTarget(request.route);
  if (target?.kind === 'sync') {
    if (request.hasChunks !== true) {
      reply(400, { ok: false, error: 'WIP sync RPC requires chunked transfer' });
      return;
    }
    runtime.uploads.startUpload({ rpcId: request.id, expectedBytes: request.expectedBytes ?? null, home, childId: target.childId, children, reply });
    return;
  }
  void dispatchChildRpc(children, home, request)
    .then((outcome) => { if (outcome !== 'chunked') reply(outcome.status, outcome.body); })
    .catch((rpcError: unknown) => {
      runtime.logger.warn(`[hand-client] rpc ${request.route} failed: ${errorMessage(rpcError)}`);
      reply(500, { ok: false, error: 'hand RPC failed' });
    });
}

function handleInboundHomeFrame(runtime: HandClientRuntime, socket: WebSocket, rawText: string): void {
  const frame = parseHandWireFrame(rawText);
  if (frame === null) { socket.close(1008, 'invalid frame from home'); return; }
  if (frame.type === 'hello-ack') {
    if (runtime.credential === null) return;
    if (runtime.helloAckTimer !== null) { runtime.clearTimeoutFn(runtime.helloAckTimer); runtime.helloAckTimer = null; }
    runtime.reconnectAttempt = 0;
    runtime.credential.rememberDeviceId(frame.deviceId);
    runtime.linkedHome = { homeId: frame.homeId, deviceId: frame.deviceId, linkKind: 'hand', homeOrigin: runtime.credential.homeOrigin };
    transitionHandPhase(runtime, 'hello_accepted');
    void runtime.broadcast.join(socket, frame.deviceId, runtime.linkedHome).catch((joinError: unknown) => {
      runtime.logger.warn(`[hand-client] could not start feed broadcast: ${errorMessage(joinError)}`);
      socket.terminate();
    });
    return;
  }
  if (frame.type === 'hello-refused') {
    runtime.logger.warn(`[hand-client] home refused hand (${frame.reasonCode}): ${frame.reason}`);
    transitionHandPhase(runtime, 'protocol_or_name_refused', frame.reason);
    socket.close(1000, 'refused');
    finishHandClient(runtime, frame.reason, 1);
    return;
  }
  if (frame.type === 'replaced') {
    transitionHandPhase(runtime, 'replaced_by_same_device', frame.reason);
    socket.close(1000, 'replaced');
    finishHandClient(runtime, frame.reason, 0);
    return;
  }
  if (frame.type === 'rpc-request') { handleInboundRpcRequest(runtime, socket, frame); return; }
  if (frame.type === 'rpc-chunk') {
    runtime.uploads.appendChunk(frame, (status, body) => { sendHandWireFrame(socket, { type: 'rpc-reply', id: frame.id, status, body }); });
  }
}

function isTerminalPhase(runtime: HandClientRuntime): boolean {
  return runtime.phase === 'revoked' || runtime.phase === 'closed';
}

async function probeAfterFailedUpgrade(runtime: HandClientRuntime): Promise<void> {
  const credential = runtime.credential;
  if (credential === null || isTerminalPhase(runtime)) return;
  const infoCheck = await checkMachineInfo(credential.homeOrigin, credential.deviceCookie, runtime.options.build);
  if (isTerminalPhase(runtime)) return;
  if (infoCheck.kind === 'version-refused') {
    transitionHandPhase(runtime, 'protocol_or_name_refused', infoCheck.problem);
    finishHandClient(runtime, `home ${infoCheck.problem}`, 1);
    return;
  }
  const handProtocolProblem = homeHandProtocolRefusal(infoCheck);
  if (handProtocolProblem !== null) {
    transitionHandPhase(runtime, 'protocol_or_name_refused', handProtocolProblem);
    finishHandClient(runtime, handProtocolProblem, 1);
    return;
  }
  if (infoCheck.kind === 'failed' && infoCheck.reasonCode !== null) {
    if (infoCheck.reasonCode === 'pairing-lost') credential.forget();
    transitionHandPhase(runtime, infoCheck.reasonCode === 'pairing-lost' ? 'pairing_revoked' : 'protocol_or_name_refused', infoCheck.problem);
    finishHandClient(runtime, `home ${infoCheck.problem}`, 1);
    return;
  }
  transitionHandPhase(runtime, 'dial_failed');
  scheduleHandReconnect(runtime);
}

function sendInitialHello(runtime: HandClientRuntime, socket: WebSocket): void {
  transitionHandPhase(runtime, 'ws_opened');
  runtime.helloAckTimer = unrefTimer(runtime.setTimeoutFn(() => {
    runtime.helloAckTimer = null;
    if (runtime.activeSocket === socket && runtime.phase === 'authenticating') socket.terminate();
  }, LAUNCH_PROBE_TIMEOUT_MS));
  void Promise.all([
    runtime.options.readMachineInfo(),
    Promise.resolve(runtime.options.localAgents()),
    Promise.resolve(runtime.options.localLoginAgents?.() ?? null),
  ]).then(([machineInfo, advertisedAgents, loginAgents]) => {
    if (runtime.activeSocket !== socket || socket.readyState !== WebSocket.OPEN) return;
    sendHandWireFrame(socket, {
      type: 'hello', name: runtime.options.name, build: runtime.options.build,
      protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: HAND_LINK_MIN_PROTOCOL, info: machineInfo,
      localAgents: advertisedAgents.slice(0, HAND_LINK_WIRE_PROFILE.maxLocalAgents),
      ...(loginAgents === null ? {} : { localLoginAgents: loginAgents.slice(0, HAND_LINK_WIRE_PROFILE.maxLocalAgents) }),
    });
  }).catch((infoError: unknown) => {
    runtime.logger.warn(`[hand-client] could not read machine info: ${errorMessage(infoError)}`);
    socket.terminate();
  });
}

function handleSocketClosed(runtime: HandClientRuntime, socket: WebSocket, closeCode: number, hasOpened: boolean): void {
  runtime.sockets.delete(socket);
  if (runtime.activeSocket !== socket) return;
  if (runtime.helloAckTimer !== null) { runtime.clearTimeoutFn(runtime.helloAckTimer); runtime.helloAckTimer = null; }
  runtime.activeSocket = null;
  runtime.linkedHome = null;
  runtime.uploads.abortAll().catch(logUploadError(runtime.logger, 'aborting uploads on close failed'));
  if (runtime.isSettled || runtime.phase === 'revoked' || runtime.phase === 'closed') return;
  if (closeCode === HAND_LINK_WIRE_PROFILE.replacedCloseCode) {
    const reason = 'replaced by newer connection from same device';
    transitionHandPhase(runtime, 'replaced_by_same_device', reason);
    finishHandClient(runtime, reason, 0);
    return;
  }
  if (!hasOpened) {
    probeAfterFailedUpgrade(runtime).catch((probeError: unknown) => {
      runtime.logger.warn(`[hand-client] failed upgrade probe error: ${errorMessage(probeError)}`);
      transitionHandPhase(runtime, 'dial_failed');
      scheduleHandReconnect(runtime);
    });
    return;
  }
  transitionHandPhase(runtime, 'ws_closed');
  scheduleHandReconnect(runtime);
}

function openHandSocket(runtime: HandClientRuntime): void {
  if (runtime.credential === null || runtime.phase !== 'connecting') return;
  let hasOpened = false;
  const socket = new WebSocket(handWebSocketUrlOf(runtime.credential.homeOrigin), {
    headers: { cookie: cookieHeaderOf(runtime.credential.deviceCookie) },
    maxPayload: MACHINE_FRAME_MAX_BYTES,
    maxFragments: MACHINE_FRAME_MAX_FRAGMENTS,
  });
  runtime.activeSocket = socket;
  runtime.sockets.add(socket);
  runtime.heartbeat.track(socket);
  runtime.heartbeat.start();
  socket.once('open', () => {
    if (runtime.activeSocket !== socket) return;
    hasOpened = true;
    sendInitialHello(runtime, socket);
  });
  socket.on('unexpected-response', () => {
    if (runtime.activeSocket !== socket) return;
    socket.terminate();
  });
  socket.on('message', (rawBytes) => { if (runtime.activeSocket === socket) handleInboundHomeFrame(runtime, socket, String(rawBytes)); });
  socket.on('error', () => { if (runtime.activeSocket === socket && runtime.phase === 'connecting') transitionHandPhase(runtime, 'dial_failed'); });
  socket.once('close', (closeCode: number) => handleSocketClosed(runtime, socket, closeCode, hasOpened));
}

function createHandClient(options: HandClientOptions) {
  const { setTimeoutFn = DEFAULT_TIMER_FNS.setTimeoutFn, clearTimeoutFn = DEFAULT_TIMER_FNS.clearTimeoutFn, logger = console } = options;
  let doneResolve: (outcome: { reason: string; exitCode: number }) => void = () => {};
  const donePromise = new Promise<{ reason: string; exitCode: number }>((resolve) => { doneResolve = resolve; });
  const sockets = new Set<WebSocket>();
  const runtime: HandClientRuntime = {
    options, setTimeoutFn, clearTimeoutFn, logger, sockets,
    heartbeat: createHeartbeat({ servers: [{ clients: sockets }] }),
    uploads: createChunkUploadTracker({ setTimeoutFn, clearTimeoutFn, logger }),
    broadcast: createFeedBroadcast({
      listSummaries: options.listSummaries, machineFacts: options.machineFacts,
      readMachineInfo: options.readMachineInfo, savedConfigSettled: options.savedConfigSettled,
      isDeviceTrusted: () => runtime.phase !== 'revoked' && runtime.phase !== 'closed',
      childNews: options.childNews,
      serializeFeedFrame: (frame: MachineFeedFrame) => JSON.stringify({ type: 'feed', frame }),
      serializeChildFrame: (frame: MachineChildFrame) => JSON.stringify({ type: 'child-frame', frame }),
    }),
    phase: 'closed', activeSocket: null, linkedHome: null, reconnectTimer: null, helloAckTimer: null, reconnectAttempt: 0,
    credential: null, isSettled: false, doneResolve,
    dialAction: () => openHandSocket(runtime),
  };

  return {
    start: async (): Promise<{ ok: true } | { ok: false; error: string }> => {
      const resolved = await resolveHandCookie(options);
      if (!resolved.ok) return resolved;
      runtime.credential = resolved.credential;
      runtime.phase = 'connecting';
      options.onStateChange?.(runtime.phase);
      runtime.dialAction();
      return { ok: true };
    },
    stop: async (): Promise<void> => {
      clearHandTimers(runtime);
      transitionHandPhase(runtime, 'stopped');
      const socket = runtime.activeSocket;
      runtime.activeSocket = null;
      runtime.linkedHome = null;
      socket?.close(1000, 'hand stopping');
      await runtime.uploads.abortAll();
      finishHandClient(runtime, 'stopped', 0);
    },
    phase: (): HandLinkPhase => runtime.phase,
    linkedDeviceId: (): string | null => runtime.linkedHome?.deviceId ?? runtime.credential?.deviceId ?? null,
    done: donePromise,
    noteSessionChanged: runtime.broadcast.noteSessionChanged,
    sendToHome: runtime.broadcast.sendToHome,
  };
}

type HandClient = ReturnType<typeof createHandClient>;

export { createHandClient, readSavedHandDeviceIds };
export type { HandClient };
