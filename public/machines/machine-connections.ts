import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { CLIENT_MESSAGE_CLASS } from '#shared/contracts/control/message-classes.ts';
import type { ClientMessageClass } from '#shared/contracts/control/message-classes.ts';
import { clearHeaderError, reportHeaderError } from '../action-status.ts';
import { createHoldingSender } from '../client-error-core.ts';
import { HANDSHAKE_DEADLINE_MS } from '../connection-supervisor-core.ts';
import { createControlClient, setMachineServers } from '../control-ws.ts';
import type { ControlClient, ControlRequestOptions } from '../control-ws.ts';
import { setForwardingPath } from '../server-url.ts';
import { linkedMachines, onMachinesApplied } from '../state/collections/machines.ts';
import { forgetMachineSessions, ingestMachineMessage } from '../state/ingest.ts';
import { requestMachineFramePath } from '../state/machine-frame-path-request.ts';
import { machineSeqTracker } from '../state/seq.ts';
import { machineNameOf, sessionServers } from '../state/session-servers.ts';
import { TYPES_SENT_TO_MACHINE } from '../state/session-servers-core.ts';
import { forgetServerToken, loadPageToken } from '../ws-token.ts';

interface MachineConnection {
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

const connectionByMachineId = new Map<string, MachineConnection>();
const machineOpenedListeners = new Set<(machineId: string) => void>();
let isMachineInUse: (machineId: string) => boolean = () => false;

function connectedMachineIds(): Set<string> {
  return new Set(linkedMachines().flatMap(({ machine }) => (machine.state === 'connected' && machine.canOpenFrame !== false ? [machine.id] : [])));
}

function isLinked(machineId: string): boolean {
  return linkedMachines().some(({ machine }) => machine.id === machineId && machine.canOpenFrame !== false);
}

async function loadMachineToken(machineId: string, client: ControlClient): Promise<string> {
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

function createConnection(machineId: string): MachineConnection {
  const client = createControlClient({
    server: machineId,
    loadToken: () => loadMachineToken(machineId, client),
    mayAnswer: (reply, askedId) => sessionServers.mayAnswer(machineId, reply, askedId),
    maxUnsentWaitMs: HELD_MESSAGE_DEADLINE_MS,
    onMessage: (message: ServerMessage) => { ingestMachineMessage(machineId, message); },
    onAnswerSeq: (seq) => { machineSeqTracker(machineId).advance(seq); },
    onUnreadableMessage: createUnreadableNotice(machineId),
    onSocketChange: createHandshakeWatch(() => { client.raceHandshake(); }),
    onRequestsSettled: () => { settleMachineConnection(machineId); },
    onOpened: () => {
      sender.flushHeld();
      settleMachineConnection(machineId);
      for (const listener of [...machineOpenedListeners]) listener(machineId);
    },
  });
  const sender = createMachineSender(machineId, client.send);
  return { client, sendOrHold: sender.sendOrHold, stopHolding: sender.stopHolding, closeTimer: null };
}

export function onMachineOpened(listener: (machineId: string) => void): () => void {
  machineOpenedListeners.add(listener);
  return () => { machineOpenedListeners.delete(listener); };
}

export function connectMachine(machineId: string): MachineConnection | null {
  if (!isLinked(machineId)) return null;
  const known = connectionByMachineId.get(machineId);
  if (known) return known;
  const connection = createConnection(machineId);
  connectionByMachineId.set(machineId, connection);
  connection.client.connect();
  return connection;
}

function closeMachineConnection(machineId: string): void {
  const connection = connectionByMachineId.get(machineId);
  if (!connection) return;
  if (connection.closeTimer !== null) clearTimeout(connection.closeTimer);
  connectionByMachineId.delete(machineId);
  connection.stopHolding();
  connection.client.close();
  forgetMachineSessions(machineId);
  forgetServerToken(machineId);
  setForwardingPath(machineId, null);
  machineSeqTracker(machineId).reset();
}

function isNeeded(machineId: string, { client }: MachineConnection): boolean {
  return isMachineInUse(machineId) || client.hasPendingRequests();
}

function closeIfUnneeded(machineId: string): void {
  const connection = connectionByMachineId.get(machineId);
  if (!connection) return;
  connection.closeTimer = null;
  if (!isNeeded(machineId, connection)) closeMachineConnection(machineId);
}

export function settleMachineConnection(machineId: string): void {
  const connection = connectionByMachineId.get(machineId);
  if (!connection) return;
  if (connection.closeTimer !== null) clearTimeout(connection.closeTimer);
  const waitMs = connection.client.isOpen() ? CLOSE_GRACE_MS : HELD_MESSAGE_DEADLINE_MS;
  connection.closeTimer = isNeeded(machineId, connection) ? null : setTimeout(closeIfUnneeded, waitMs, machineId);
}

export function settleEveryMachineConnection(): void {
  for (const machineId of [...connectionByMachineId.keys()]) settleMachineConnection(machineId);
}

export function startMachineConnections(isInUse: (machineId: string) => boolean): void {
  isMachineInUse = isInUse;
  setMachineServers({
    serverOf: sessionServers.serverOf,
    send(machineId, message) {
      const connection = connectMachine(machineId);
      if (connection === null) return false;
      const isSent = connection.sendOrHold(message);
      settleMachineConnection(machineId);
      return isSent;
    },
    sendIfOpen(machineId, message) { connectionByMachineId.get(machineId)?.client.send(message); },
    reconnect(machineId) { connectionByMachineId.get(machineId)?.client.reconnectNow(); },
    followHomeSocket(step) { for (const { client } of connectionByMachineId.values()) client[step](); },
    request(machineId, type, payload, options: ControlRequestOptions) {
      const connection = connectMachine(machineId);
      if (connection === null) return Promise.reject(new Error(NOT_LINKED_TEXT));
      if (!TYPES_SENT_TO_MACHINE.includes(type)) return Promise.reject(new Error(`${type} never goes to a linked machine.`));
      return connection.client.request(type, payload, options);
    },
  });
  let previouslyConnectedIds = connectedMachineIds();
  onMachinesApplied((message) => {
    if (message.type === 'snapshot') return;
    for (const machineId of [...connectionByMachineId.keys()]) if (!isLinked(machineId)) closeMachineConnection(machineId);
    const connectedIds = connectedMachineIds();
    for (const [machineId, { client }] of connectionByMachineId) {
      if (connectedIds.has(machineId) && !previouslyConnectedIds.has(machineId) && !client.isOpen()) client.reconnectNow();
    }
    previouslyConnectedIds = connectedIds;
  });
}
