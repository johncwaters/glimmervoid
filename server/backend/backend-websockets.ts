import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { WebSocketError } from 'ws';
import type { ScreenSnapshot } from '../../session/session-output.ts';
import type { Session } from '../../session/sessions.ts';
import { CONTROL_FRAME_MAX_BYTES } from '../../shared/contracts/control-messages.ts';
import { describeDataAttach, FAST_TERMINAL_CLOSE_MS, LOGGED_FAST_CLOSE_COUNTS, OUTPUT_BEAT_INTERVAL_MS, parseDataAttach, parseDataClientMessage } from '../../shared/contracts/data-messages.ts';
import type { InputAckFrame, OutputBeatFrame, PtySizeFrame } from '../../shared/contracts/data-messages.ts';
import { createTerminalInputDeduper } from '../core/terminal-input-dedupe-core.ts';
import type { TerminalInputDeduper } from '../core/terminal-input-dedupe-core.ts';
import { createReplayLog } from '../core/control-replay-core.ts';
import type { ControlMessageRecord, ReplayLog } from '../core/control-replay-core.ts';
import { attachControlSeq, isLegacyDisplayHomeHeaders, sendStampedControlFrame } from '../control/control-seq.ts';
import { decideControlSend } from '../core/control-send-core.ts';
import { decideHostAllowed } from '../core/host-policy.ts';
import { awaitBounded } from '../core/shutdown-core.ts';
import type { OutcomeRecorder } from '../../shared/outcome-names.ts';
import { classifyRequestOrigin, decideUpgradeAccess } from '../core/request-trust.ts';
import type { RequestTrust } from '../core/request-trust.ts';
import { classifyUpgradePath, dataSessionIdFromUrl, isMachineUpgradeRoute, isSameMachineViewer, refusedUpgradeStatus, upgradeTokenFromUrl, webOriginOf } from '../core/upgrade-route.ts';
import type { MachineUpgradeRoute } from '../core/upgrade-route.ts';
import { resolveSessionSize } from '../core/viewer-size-core.ts';
import { hasOpenSessionViewer } from '../core/memory-admission-core.ts';
import type { DataSocketViewerState } from '../core/memory-admission-core.ts';
import { TRANSFER_FRAME_MAX_BYTES } from './transfer-socket.ts';
import { createWsSender } from '../ws-sender.ts';
import type { WsSender } from '../ws-sender.ts';
import { clock } from '../../shared/clock.ts';

type ControlBroadcast = (message: ControlMessageRecord) => void;

type FlushedControlBroadcast = (message: ControlMessageRecord) => Promise<void>;

const CONTROL_FLUSH_CAP_MS = 1000;

type ControlSocket = WebSocket & { glimmervoidTrust?: RequestTrust; glimmervoidDeviceId?: string | null };

type UpgradeSocket = Duplex & { localPort?: number; remoteAddress?: string };

const RETIRED_HUB_ROLE_HEADER = 'x-glimmervoid-role';

interface ViewerSizeRecord {
  cols: number;
  rows: number;
  resizeSeq: number;
}

interface BackendWebSocketDependencies {
  remote: { allowedOrigins: string[] };
  remoteAuth: { isUpgradeAuthorized: (request: IncomingMessage) => boolean; isOwner?: (request: IncomingMessage) => boolean; authenticate?: (request: IncomingMessage) => { device: { id: string } | null } };
  remoteListenerPort: () => number | null;
  allowedHosts: string[];
  listenerPortsFor: (socket: { localPort?: number | null } | null) => number[];
  tokenMatches: (token: string | null) => boolean;
  hasOtherUpgradeListener?: boolean;
  tryPreviewUpgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
  acceptMachineUpgrade?: (route: MachineUpgradeRoute, request: IncomingMessage, socket: UpgradeSocket, head: Buffer, deviceId: string) => void;
  getSession: (id: string) => Session | null;
  recordOutcome?: OutcomeRecorder;
  logger: Pick<Console, 'warn'>;
}

type ControlConnectionHandler = (socket: WebSocket, request: IncomingMessage) => void;

interface BackendWebSockets {
  controlWss: WebSocketServer;
  onControlConnection(handleConnection: ControlConnectionHandler): void;
  dataWss: WebSocketServer;
  transferWss: WebSocketServer;
  controlReplayLog: ReplayLog;
  sessionDataClients: Map<string, Map<WebSocket, ViewerSizeRecord | null>>;
  sessionViewerStates(sessionId: string): DataSocketViewerState[];
  lastTerminalViewerLeftAtMs: Map<string, number>;
  broadcastControl: ControlBroadcast;
  broadcastControlFlushed: FlushedControlBroadcast;
  viewerControlClientCount(): number;
  isViewerConnected(): boolean;
  closeSessionDataClients(sessionId: string): void;
  closeUntrustedSockets(isDeviceTrusted: (deviceId: string) => boolean): void;
  attachDataConnection(): void;
  handleUpgrade(request: IncomingMessage, socket: UpgradeSocket, head: Buffer): void;
  dashboardOrigin(): string | null;
}

function rejectEgressUpgrade(socket: UpgradeSocket, statusLine: string): true {
  socket.on('error', () => { socket.destroy(); });
  socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
  return true;
}

function sendControlFrame(client: WebSocket, payload: string, type: string, seq: number, logger: Pick<Console, 'warn'>, onWritten: () => void = () => {}): void {
  if (client.readyState !== 1) { onWritten(); return; }
  const decision = decideControlSend({ bufferedAmount: client.bufferedAmount, type });
  if (decision.action === 'drop') {
    onWritten();
    return;
  }
  if (decision.action === 'close') {
    logger.warn(`[control-ws] client past the buffer ceiling (${client.bufferedAmount} bytes) - closing so it reconnects`);
    try {
      client.terminate();
    } catch {}
    onWritten();
    return;
  }
  sendStampedControlFrame(client as ControlSocket, payload, seq, () => onWritten());
}

function sendPtySizeFrame(sender: WsSender, size: { cols: number; rows: number; seq: number }): void {
  const frame: PtySizeFrame = { type: 'pty-size', cols: size.cols, rows: size.rows, seq: size.seq };
  sender.sendOutOfBand(Buffer.from(JSON.stringify(frame), 'utf8'), 'pty-size');
}

function sendInputAckFrame(sender: WsSender, seq: number): void {
  const frame: InputAckFrame = { type: 'input-ack', seq };
  sender.sendOutOfBand(Buffer.from(JSON.stringify(frame), 'utf8'), 'input-ack');
}

const OUTPUT_BEAT_FRAME = Buffer.from(JSON.stringify({ type: 'output-beat' } satisfies OutputBeatFrame), 'utf8');

const NO_LIVE_SESSION_KEY = '';

function frameType(stamped: ControlMessageRecord): string {
  return typeof stamped.type === 'string' ? stamped.type : '';
}

function createBackendWebSockets(dependencies: BackendWebSocketDependencies): BackendWebSockets {
  const {
    remote,
    remoteAuth,
    remoteListenerPort,
    allowedHosts,
    listenerPortsFor,
    tokenMatches,
    hasOtherUpgradeListener = false,
    tryPreviewUpgrade = () => false,
    acceptMachineUpgrade = (_route, _request, socket) => socket.destroy(),
    getSession,
    recordOutcome = () => {},
    logger,
  } = dependencies;
  const controlWss = new WebSocketServer({ noServer: true, maxPayload: CONTROL_FRAME_MAX_BYTES, perMessageDeflate: true });
  const dataWss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate: true });
  const transferWss = new WebSocketServer({ noServer: true, maxPayload: TRANSFER_FRAME_MAX_BYTES, perMessageDeflate: false });
  const webSocketServerByRoute = { control: controlWss, data: dataWss, transfer: transferWss };
  const controlConnectionHandlers: ControlConnectionHandler[] = [(socket) => {
    recordOutcome('controlWsOpened');
    const openedAtMs = clock.nowMs();
    socket.on('close', (code: number, reason: Buffer) => {
      recordOutcome('controlWsClosed');
      logger.warn(`[control-ws] closed after ${clock.nowMs() - openedAtMs} ms: code ${code}, reason '${reason.toString()}', ${controlWss.clients.size} control clients left`);
    });
  }];
  const controlReplayLog = createReplayLog({ now: clock.nowMs });
  controlWss.on('connection', (socket, request) => {
    attachControlSeq(socket as ControlSocket, controlReplayLog, { shouldClampLegacyDisplay: isLegacyDisplayHomeHeaders(request.headers) });
    for (const handleConnection of controlConnectionHandlers) handleConnection(socket, request);
  });
  const sessionDataClients = new Map<string, Map<WebSocket, ViewerSizeRecord | null>>();
  const pausedDataSockets = new WeakSet<WebSocket>();
  const lastTerminalViewerLeftAtMs = new Map<string, number>();

  function viewerStatesOf(clients: ReadonlyMap<WebSocket, ViewerSizeRecord | null> | undefined): DataSocketViewerState[] {
    if (!clients) return [];
    const states: DataSocketViewerState[] = [];
    for (const [socket, size] of clients) {
      states.push({ isClaimed: size !== null, isOutputPaused: pausedDataSockets.has(socket) });
    }
    return states;
  }

  function sessionViewerStates(sessionId: string): DataSocketViewerState[] {
    return viewerStatesOf(sessionDataClients.get(sessionId));
  }
  const fastCloseCountBySessionKey = new Map<string, number>();
  const socketsClosedByServer = new WeakSet<WebSocket>();
  const socketsClosedForSessionRemoval = new WeakSet<WebSocket>();
  let nextViewerResizeSeq = 0;

  function controlClients(): Iterable<ControlSocket> {
    return controlWss.clients as Set<ControlSocket>;
  }

  function stampControlFrame(message: ControlMessageRecord): { payload: string; type: string; seq: number } {
    const stamped = controlReplayLog.stamp(message);
    return { payload: JSON.stringify(stamped), type: frameType(stamped), seq: stamped.seq };
  }

  function broadcastControl(message: ControlMessageRecord): void {
    const { payload, type, seq } = stampControlFrame(message);
    for (const client of controlClients()) {
      sendControlFrame(client, payload, type, seq, logger);
    }
  }

  async function broadcastControlFlushed(message: ControlMessageRecord): Promise<void> {
    const { payload, type, seq } = stampControlFrame(message);
    const framesWritten = [...controlClients()].map((client) => new Promise<void>((resolve) => sendControlFrame(client, payload, type, seq, logger, resolve)));
    await awaitBounded(framesWritten, { capMs: CONTROL_FLUSH_CAP_MS });
  }

  function viewerControlClientCount(): number {
    return controlWss.clients.size;
  }

  function isViewerConnected(): boolean {
    return [...controlWss.clients].some((client) => client.readyState === 1);
  }

  const sessionInputDeduperById = new Map<string, TerminalInputDeduper>();

  function inputDeduperFor(sessionId: string): TerminalInputDeduper {
    const existing = sessionInputDeduperById.get(sessionId);
    if (existing) return existing;
    const created = createTerminalInputDeduper();
    sessionInputDeduperById.set(sessionId, created);
    return created;
  }

  function closeSessionDataClients(sessionId: string): void {
    sessionInputDeduperById.delete(sessionId);
    const clients = sessionDataClients.get(sessionId);
    if (!clients) return;
    const hadOpenViewer = hasOpenSessionViewer(viewerStatesOf(clients));
    for (const socket of clients.keys()) {
      socketsClosedForSessionRemoval.add(socket);
      closeDataSocketFromServer(socket, 1001, 'Session removed');
    }
    if (hadOpenViewer) lastTerminalViewerLeftAtMs.set(sessionId, clock.nowMs());
    sessionDataClients.delete(sessionId);
    fastCloseCountBySessionKey.delete(sessionId);
  }

  function closeDataSocketFromServer(socket: WebSocket, code: number, reason: string): void {
    socketsClosedByServer.add(socket);
    socket.close(code, reason);
  }

  function logDataSocketClose(socket: WebSocket, sessionId: string | null, attachDescription: string, openedAtMs: number, code: number, reason: string): void {
    if (socketsClosedForSessionRemoval.has(socket)) return;
    const openMs = clock.nowMs() - openedAtMs;
    const isReject = code === 1008;
    const session = sessionId === null ? null : getSession(sessionId);
    const sessionKey = session ? session.id : NO_LIVE_SESSION_KEY;
    const label = session ? `${session.name}, session ${session.id},` : `unknown session ${sessionId ?? '(invalid id)'}`;
    const closer = socketsClosedByServer.has(socket) ? 'server' : 'peer';
    const closeLine = `[data-ws] ${label} closed after ${openMs} ms by ${closer}: code ${code}, reason '${reason}', attach ${attachDescription}`;
    if (openMs >= FAST_TERMINAL_CLOSE_MS && !isReject) {
      fastCloseCountBySessionKey.delete(sessionKey);
      logger.warn(closeLine);
      return;
    }
    const fastCloseCount = (fastCloseCountBySessionKey.get(sessionKey) ?? 0) + 1;
    fastCloseCountBySessionKey.set(sessionKey, fastCloseCount);
    if (!LOGGED_FAST_CLOSE_COUNTS.has(fastCloseCount)) return;
    logger.warn(`${closeLine}, fast close ${fastCloseCount}x`);
  }

  function attachDataConnection(): void {
    dataWss.on('connection', (socket, request) => {
      recordOutcome('dataWsOpened');
      const openedAtMs = clock.nowMs();
      const sessionId = dataSessionIdFromUrl(request.url);
      const attach = parseDataAttach(request.url);
      socket.on('close', (code, reason) => {
        recordOutcome('dataWsClosed');
        logDataSocketClose(socket, sessionId, describeDataAttach(attach), openedAtMs, code, reason.toString());
      });
      let attachedSession: Session | null = null;
      socket.on('error', (error) => reportDataSocketError(attachedSession, sessionId, error));
      if (sessionId === null) {
        closeDataSocketFromServer(socket, 1008, 'Invalid session id');
        return;
      }
      const session = getSession(sessionId);
      if (!session) {
        closeDataSocketFromServer(socket, 1008, 'Session not found');
        return;
      }
      if (!session.hasTerminal) {
        closeDataSocketFromServer(socket, 1008, 'Session has no terminal');
        return;
      }
      attachedSession = session;
      if (attach.history === 'screen') {
        wireDataSocket(socket, session, sessionId, session.getScreenSnapshot(), { isAttachedPaused: attach.isOutputPaused, isDeepAttach: false });
        return;
      }
      const messagesBeforeWiring: unknown[] = [];
      const holdMessage = (raw: unknown): void => {
        messagesBeforeWiring.push(raw);
      };
      socket.on('message', holdMessage);
      session.getDeepScreenSnapshot().then(
        (snapshot) => {
          socket.off('message', holdMessage);
          if (socket.readyState !== WebSocket.OPEN) return;
          if (getSession(sessionId) !== session) {
            closeDataSocketFromServer(socket, 1008, 'Session not found');
            return;
          }
          wireDataSocket(socket, session, sessionId, snapshot, { isAttachedPaused: attach.isOutputPaused, isDeepAttach: true });
          for (const raw of messagesBeforeWiring) socket.emit('message', raw, false);
        },
        (error: unknown) => {
          logger.warn(`[data-ws] Deep history failed for ${session.name}: ${String(error)}`);
          closeDataSocketFromServer(socket, 1011, 'History unavailable');
        },
      );
    });
  }

  function reportDataSocketError(session: Session | null, sessionId: string | null, error: WebSocketError): void {
    if (!session) {
      logger.warn(`[data-ws] Error on a refused terminal socket for ${sessionId ?? '(invalid id)'}: ${error.message}`);
      return;
    }
    const isPayload = error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH';
    const reason = isPayload ? 'Message too large - try pasting smaller chunks' : error.message;
    logger.warn(`[data-ws] Error for ${session.name}: ${error.message}`);
    broadcastControl({
      type: 'session-error',
      id: session.id,
      session: session.name,
      message: reason,
      timestamp: clock.nowMs(),
    });
  }

  function wireDataSocket(socket: WebSocket, session: Session, sessionId: string, snapshot: ScreenSnapshot, { isAttachedPaused, isDeepAttach }: { isAttachedPaused: boolean; isDeepAttach: boolean }): void {
    let viewerSizes = sessionDataClients.get(sessionId);
    if (!viewerSizes) {
      viewerSizes = new Map();
      sessionDataClients.set(sessionId, viewerSizes);
    }
    const activeSessionId = sessionId;
    const viewerSizeMap = viewerSizes;
    viewerSizeMap.set(socket, null);

    const applyResolvedSize = (departing: boolean): void => {
      const resolved = resolveSessionSize({
        viewers: viewerSizeMap,
        ...(departing ? { departingKey: socket } : {}),
        current: session.ptySize(),
      });
      if (!resolved.changed) return;
      session.resize(resolved.cols, resolved.rows);
    };

    let resizeSeqAtPause: number | null = isAttachedPaused ? session.ptySize().seq : null;
    if (isAttachedPaused) pausedDataSockets.add(socket);
    if (!isAttachedPaused) lastTerminalViewerLeftAtMs.delete(activeSessionId);

    const noteViewerLeftIfLast = (wasOpen: boolean): void => {
      if (!wasOpen) return;
      if (sessionDataClients.get(activeSessionId) !== viewerSizeMap) return;
      if (hasOpenSessionViewer(viewerStatesOf(viewerSizeMap))) return;
      lastTerminalViewerLeftAtMs.set(activeSessionId, clock.nowMs());
    };

    const releaseViewerSize = (): void => {
      if (!viewerSizeMap.get(socket)) return;
      const wasOpen = hasOpenSessionViewer(viewerStatesOf(viewerSizeMap));
      viewerSizeMap.set(socket, null);
      noteViewerLeftIfLast(wasOpen);
      if (sessionDataClients.get(activeSessionId) !== viewerSizeMap) return;
      applyResolvedSize(true);
    };

    let lastOutputBeatAt = 0;
    const sendOutputBeat = (): void => {
      const now = clock.nowMs();
      if (now - lastOutputBeatAt < OUTPUT_BEAT_INTERVAL_MS) return;
      lastOutputBeatAt = now;
      sender.sendDroppable(OUTPUT_BEAT_FRAME);
    };
    const sender = createWsSender(socket, {
      source: { getBufferSince: (offset: number) => session.getBufferSince(offset) },
      startOffset: snapshot.offset,
      isStartedPaused: isAttachedPaused,
      heldAttachSnapshot: isAttachedPaused && isDeepAttach ? snapshot : null,
      onPausedData: sendOutputBeat,
    });
    sendPtySizeFrame(sender, session.ptySize());
    if (snapshot.data && !isAttachedPaused) sender.sendImmediate(snapshot.data, 0);

    const dataListener = (data: string) => sender.onData(data);
    session.on('data', dataListener);
    const resizeListener = (size: { cols: number; rows: number; seq: number }) => sendPtySizeFrame(sender, size);
    session.on('resize', resizeListener);
    socket.on('message', (raw) => {
      const message = parseDataClientMessage(String(raw));
      if (!message) return;

      if (message.type === 'input') {
        if (message.data.length > 16384) {
          logger.warn(`[data-ws] Rejected oversized input (${message.data.length} chars) for ${session.name}`);
          broadcastControl({
            type: 'session-error',
            id: session.id,
            session: session.name,
            message: 'Paste too large - try pasting smaller chunks',
            timestamp: clock.nowMs(),
          });
          if (message.seq !== undefined) sendInputAckFrame(sender, message.seq);
          return;
        }
        if (message.clientId !== undefined && message.seq !== undefined) {
          if (!inputDeduperFor(activeSessionId).accept(message.clientId, message.seq)) {
            sendInputAckFrame(sender, message.seq);
            return;
          }
        }
        session.write(message.data);
        sender.markInputFlush();
        session.noteOperatorInput(message.data);
        if (message.seq !== undefined) sendInputAckFrame(sender, message.seq);
        return;
      }
      if (message.type === 'claim') {
        if (sessionDataClients.get(activeSessionId) !== viewerSizeMap) return;
        lastTerminalViewerLeftAtMs.delete(activeSessionId);
        nextViewerResizeSeq += 1;
        viewerSizeMap.set(socket, { cols: message.cols, rows: message.rows, resizeSeq: nextViewerResizeSeq });
        applyResolvedSize(false);
        return;
      }
      if (message.type === 'unview') {
        releaseViewerSize();
        return;
      }
      if (message.type === 'pause-output') {
        const wasOpen = hasOpenSessionViewer(viewerStatesOf(viewerSizeMap));
        resizeSeqAtPause ??= session.ptySize().seq;
        pausedDataSockets.add(socket);
        sender.pauseOutput();
        noteViewerLeftIfLast(wasOpen);
        return;
      }
      if (message.type !== 'resume-output' || resizeSeqAtPause === null) return;
      const hasResizedWhilePaused = session.ptySize().seq !== resizeSeqAtPause;
      resizeSeqAtPause = null;
      pausedDataSockets.delete(socket);
      if (sessionDataClients.get(activeSessionId) === viewerSizeMap) lastTerminalViewerLeftAtMs.delete(activeSessionId);
      sender.resumeOutput({
        outputOffset: session.getOutputOffset(),
        hasResizedWhilePaused,
        readScreenSnapshot: () => session.getScreenSnapshot(),
      });
    });

    socket.on('close', () => {
      session.removeListener('data', dataListener);
      session.removeListener('resize', resizeListener);
      sender.destroy();
      const wasOpen = hasOpenSessionViewer(viewerStatesOf(viewerSizeMap));
      releaseViewerSize();
      const clients = sessionDataClients.get(activeSessionId);
      if (!clients) return;
      clients.delete(socket);
      noteViewerLeftIfLast(wasOpen);
      if (clients.size === 0) sessionDataClients.delete(activeSessionId);
    });
  }

  let dashboardOrigin: string | null = null;

  function handleUnknownUpgrade(trust: 'local' | 'remote', request: IncomingMessage, socket: UpgradeSocket, head: Buffer): void {
    if (decideHostAllowed(request.headers.host, allowedHosts) && tryPreviewUpgrade(request, socket, head)) return;
    if (trust === 'remote' || !hasOtherUpgradeListener) socket.destroy();
  }

  function tryEgressUpgrade(route: ReturnType<typeof classifyUpgradePath>, trust: 'local' | 'remote', request: IncomingMessage, socket: UpgradeSocket, head: Buffer): boolean {
    if (route !== 'machine-egress') return false;
    if (trust !== 'remote' || request.headers.origin !== undefined) return rejectEgressUpgrade(socket, '401 Unauthorized');
    if (remoteAuth.isOwner?.(request) === false) return rejectEgressUpgrade(socket, '403 Forbidden');
    acceptMachineUpgrade(route, request, socket, head, ''); return true;
  }

  function handleUpgrade(request: IncomingMessage, socket: UpgradeSocket, head: Buffer): void {
    const route = classifyUpgradePath(request.url);
    const trust = classifyRequestOrigin({ localPort: socket.localPort, remoteListenerPort: remoteListenerPort() });
    if (route === 'unknown') { handleUnknownUpgrade(trust, request, socket, head); return; }
    if (!decideHostAllowed(request.headers.host, allowedHosts)) { socket.destroy(); return; }
    if (tryEgressUpgrade(route, trust, request, socket, head)) return;

    const authenticated = trust === 'remote' ? remoteAuth.isUpgradeAuthorized(request) : false;
    const decision = decideUpgradeAccess({
      trust,
      origin: request.headers.origin,
      allowedOrigins: remote.allowedOrigins,
      authenticated,
      listenerPorts: listenerPortsFor(socket),
      dashboardRoute: !isMachineUpgradeRoute(route),
      tokenOk: tokenMatches(upgradeTokenFromUrl(request.url)),
    });
    const refusedStatus = refusedUpgradeStatus({ route, trust, isAllowed: decision.allow, isRetiredHub: request.headers[RETIRED_HUB_ROLE_HEADER] === 'hub' });
    if (refusedStatus !== null) { socket.write(`HTTP/1.1 ${refusedStatus}\r\nConnection: close\r\n\r\n`); socket.destroy(); return; }
    const deviceId = trust === 'remote' ? remoteAuth.authenticate?.(request).device?.id ?? null : null;
    if (isMachineUpgradeRoute(route)) { acceptMachineUpgrade(route, request, socket, head, deviceId ?? ''); return; }
    if (route === 'control' && trust === 'local') dashboardOrigin = webOriginOf(request.headers.origin) ?? dashboardOrigin;
    if (route === 'data' && isSameMachineViewer({ trust, peerAddress: socket.remoteAddress, hostHeader: request.headers.host })) delete request.headers['sec-websocket-extensions'];
    const webSocketServer = webSocketServerByRoute[route];
    webSocketServer.handleUpgrade(request, socket, head, (webSocket: ControlSocket) => {
      webSocket.glimmervoidTrust = trust;
      webSocket.glimmervoidDeviceId = deviceId;
      webSocketServer.emit('connection', webSocket, request);
    });
  }

  function closeUntrustedSockets(isDeviceTrusted: (deviceId: string) => boolean): void {
    for (const socket of Object.values(webSocketServerByRoute).flatMap(({ clients }): ControlSocket[] => [...clients])) {
      if (socket.glimmervoidTrust === 'local' || (socket.glimmervoidDeviceId && isDeviceTrusted(socket.glimmervoidDeviceId))) continue;
      socketsClosedByServer.add(socket);
      socket.terminate();
    }
  }

  return {
    controlWss, onControlConnection: (handleConnection) => { controlConnectionHandlers.push(handleConnection); }, dataWss, transferWss, controlReplayLog, sessionDataClients, sessionViewerStates, lastTerminalViewerLeftAtMs, broadcastControl, broadcastControlFlushed, viewerControlClientCount, isViewerConnected, closeSessionDataClients, closeUntrustedSockets, attachDataConnection, handleUpgrade, dashboardOrigin: () => dashboardOrigin,
  };
}

export { createBackendWebSockets };
export type { ControlBroadcast, ControlConnectionHandler, ControlSocket, FlushedControlBroadcast };
