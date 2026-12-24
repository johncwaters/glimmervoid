import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { CLIENT_MESSAGE_CLASS } from '#shared/contracts/control/message-classes.ts';
import type { ClientMessageClass } from '#shared/contracts/control/message-classes.ts';
import { clearHeaderError, reportHeaderError } from '../action-status.ts';
import { createHoldingSender } from '../client-error-core.ts';
import { HANDSHAKE_DEADLINE_MS } from '../connection-supervisor-core.ts';
import { createControlClient, setNodeServers } from '../control-ws.ts';
import type { ControlClient, ControlRequestOptions } from '../control-ws.ts';
import { setForwardingPath } from '../server-url.ts';
import { linkedMachines, onMachinesApplied } from '../state/collections/machines.ts';
import { forgetNodeSessions, ingestNodeMessage } from '../state/ingest.ts';
import { requestMachineFramePath } from '../state/machine-frame-path-request.ts';
import { nodeSeqTracker } from '../state/seq.ts';
import { sessionServers } from '../state/session-servers.ts';
import { TYPES_SENT_TO_NODE } from '../state/session-servers-core.ts';
import { forgetServerToken, loadPageToken } from '../ws-token.ts';

interface NodeConnection {
  client: ControlClient;
  sendOrHold(message: Record<string, unknown>): boolean;
  stopHolding(): void;
  closeTimer: ReturnType<typeof setTimeout> | null;
}

const CLOSE_GRACE_MS = 1_500;
const HELD_MESSAGE_DEADLINE_MS = 15_000;
const UNDELIVERED_ERROR_SOURCE = 'Machine did not answer';
const UNREADABLE_ERROR_SOURCE = 'Linked machine';
const NOT_LINKED_TEXT = 'This machine is no longer linked.';

const connectionByMachineId = new Map<string, NodeConnection>();
const nodeOpenedListeners = new Set<(machineId: string) => void>();
let isMachineInUse: (machineId: string) => boolean = () => false;

function connectedMachineIds(): Set<string> {
  return new Set(linkedMachines().flatMap(({ machine }) => (machine.state === 'connected' ? [machine.id] : [])));
}

function isLinked(machineId: string): boolean {
  return linkedMachines().some(({ machine }) => machine.id === machineId);
}

function machineNameOf(machineId: string): string {
  return linkedMachines().find(({ machine }) => machine.id === machineId)?.machine.name ?? 'A linked machine';
}

async function loadNodeToken(machineId: string, client: ControlClient): Promise<string> {
  const answer = await requestMachineFramePath(machineId);
  if (connectionByMachineId.get(machineId)?.client !== client || answer.kind !== 'path') return '';
  setForwardingPath(machineId, answer.path);
  return loadPageToken(machineId);
}

function createUnreadableNotice(machineId: string): () => void {
  let isShown = false;
  return () => {
    if (isShown) return;
    isShown = true;
    reportHeaderError({ source: UNREADABLE_ERROR_SOURCE, message: `${machineNameOf(machineId)} sent something this Glimmervoid cannot read. Update Glimmervoid on both machines, then open the session again.` });
  };
}

function isAwaitedByOperator(message: Record<string, unknown>): boolean {
  return (CLIENT_MESSAGE_CLASS as Record<string, ClientMessageClass | undefined>)[String(message.type)] !== 'signal';
}

function createMachineSender(machineId: string, sendNow: ControlClient['send']) {
  const heldMessages = createHoldingSender(sendNow);
  let overdueTimer: ReturnType<typeof setTimeout> | null = null;
  let isHoldingForOperator = false;

  function reportWaiting(): void {
    reportHeaderError({ source: UNDELIVERED_ERROR_SOURCE, message: `${machineNameOf(machineId)} has not connected yet, so what you asked of it is still waiting. Check that the machine is on.` });
  }

  function stopWaiting(): boolean {
    const wasHoldingForOperator = isHoldingForOperator;
    if (overdueTimer !== null) clearTimeout(overdueTimer);
    overdueTimer = null;
    isHoldingForOperator = false;
    return wasHoldingForOperator;
  }

  return {
    sendOrHold(message: Record<string, unknown>): boolean {
      if (sendNow(message)) return true;
      if (isAwaitedByOperator(message)) {
        isHoldingForOperator = true;
        overdueTimer ??= setTimeout(reportWaiting, HELD_MESSAGE_DEADLINE_MS);
      }
      return heldMessages.sendOrHold(message);
    },
    flushHeld(): void {
      if (stopWaiting()) clearHeaderError(UNDELIVERED_ERROR_SOURCE);
      heldMessages.flushUnsent();
    },
    stopHolding(): void {
      if (!stopWaiting()) return;
      reportHeaderError({ source: UNDELIVERED_ERROR_SOURCE, message: `${machineNameOf(machineId)} did not connect, so what you asked of it did not arrive. Check that the machine is on, then try again.` });
    },
  };
}

function createHandshakeWatch(raceHandshake: () => void): (change: 'connecting' | 'opened' | 'closed') => void {
  let overdueTimer: ReturnType<typeof setTimeout> | undefined;
  return (change) => {
    clearTimeout(overdueTimer);
    if (change === 'connecting') overdueTimer = setTimeout(raceHandshake, HANDSHAKE_DEADLINE_MS);
  };
}

function createConnection(machineId: string): NodeConnection {
  const client = createControlClient({
    server: machineId,
    loadToken: () => loadNodeToken(machineId, client),
    mayAnswer: (reply, askedId) => sessionServers.mayAnswer(machineId, reply, askedId),
    maxUnsentWaitMs: HELD_MESSAGE_DEADLINE_MS,
    onMessage: (message: ServerMessage) => { ingestNodeMessage(machineId, message); },
    onAnswerSeq: (seq) => { nodeSeqTracker(machineId).advance(seq); },
    onUnreadableMessage: createUnreadableNotice(machineId),
    onSocketChange: createHandshakeWatch(() => { client.raceHandshake(); }),
    onRequestsSettled: () => { settleNodeConnection(machineId); },
    onOpened: () => {
      sender.flushHeld();
      settleNodeConnection(machineId);
      for (const listener of [...nodeOpenedListeners]) listener(machineId);
    },
  });
  const sender = createMachineSender(machineId, client.send);
  return { client, sendOrHold: sender.sendOrHold, stopHolding: sender.stopHolding, closeTimer: null };
}

export function onNodeOpened(listener: (machineId: string) => void): () => void {
  nodeOpenedListeners.add(listener);
  return () => { nodeOpenedListeners.delete(listener); };
}

export function connectNode(machineId: string): NodeConnection {
  const known = connectionByMachineId.get(machineId);
  if (known) return known;
  const connection = createConnection(machineId);
  connectionByMachineId.set(machineId, connection);
  connection.client.connect();
  return connection;
}

function closeNodeConnection(machineId: string): void {
  const connection = connectionByMachineId.get(machineId);
  if (!connection) return;
  if (connection.closeTimer !== null) clearTimeout(connection.closeTimer);
  connectionByMachineId.delete(machineId);
  connection.stopHolding();
  connection.client.close();
  forgetNodeSessions(machineId);
  forgetServerToken(machineId);
  setForwardingPath(machineId, null);
  nodeSeqTracker(machineId).reset();
}

function isNeeded(machineId: string, { client }: NodeConnection): boolean {
  return isMachineInUse(machineId) || client.hasPendingRequests();
}

function closeIfUnneeded(machineId: string): void {
  const connection = connectionByMachineId.get(machineId);
  if (!connection) return;
  connection.closeTimer = null;
  if (!isNeeded(machineId, connection)) closeNodeConnection(machineId);
}

export function settleNodeConnection(machineId: string): void {
  const connection = connectionByMachineId.get(machineId);
  if (!connection) return;
  if (connection.closeTimer !== null) clearTimeout(connection.closeTimer);
  const waitMs = connection.client.isOpen() ? CLOSE_GRACE_MS : HELD_MESSAGE_DEADLINE_MS;
  connection.closeTimer = isNeeded(machineId, connection) ? null : setTimeout(closeIfUnneeded, waitMs, machineId);
}

export function settleEveryNodeConnection(): void {
  for (const machineId of [...connectionByMachineId.keys()]) settleNodeConnection(machineId);
}

export function startNodeConnections(isInUse: (machineId: string) => boolean): void {
  isMachineInUse = isInUse;
  setNodeServers({
    serverOf: sessionServers.serverOf,
    send(machineId, message) {
      if (!isLinked(machineId)) return false;
      const isSent = connectNode(machineId).sendOrHold(message);
      settleNodeConnection(machineId);
      return isSent;
    },
    sendIfOpen(machineId, message) { connectionByMachineId.get(machineId)?.client.send(message); },
    reconnect(machineId) { connectionByMachineId.get(machineId)?.client.reconnectNow(); },
    followHomeSocket(step) { for (const { client } of connectionByMachineId.values()) client[step](); },
    request(machineId, type, payload, options: ControlRequestOptions) {
      if (!isLinked(machineId)) return Promise.reject(new Error(NOT_LINKED_TEXT));
      if (!TYPES_SENT_TO_NODE.includes(type)) return Promise.reject(new Error(`${type} never goes to a linked machine.`));
      return connectNode(machineId).client.request(type, payload, options);
    },
  });
  let previouslyConnectedIds = connectedMachineIds();
  onMachinesApplied((message) => {
    if (message.type === 'snapshot') return;
    for (const machineId of [...connectionByMachineId.keys()]) if (!isLinked(machineId)) closeNodeConnection(machineId);
    const connectedIds = connectedMachineIds();
    for (const [machineId, { client }] of connectionByMachineId) {
      if (connectedIds.has(machineId) && !previouslyConnectedIds.has(machineId) && !client.isOpen()) client.reconnectNow();
    }
    previouslyConnectedIds = connectedIds;
  });
}
