import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import {
  SERVER_MESSAGE_CLASS,
  collectionNamesForServerMessage,
} from '#shared/contracts/control/message-classes.ts';
import type { CollectionName, CollectionServerMessageType } from '#shared/contracts/control/message-classes.ts';
import { onControlMessage } from '../control-ws.ts';
import { HOME_SERVER } from '../server-url.ts';
import { applyCollectionServerMessages } from './define-collection.ts';
import type { MessageOrigin } from './define-collection.ts';
import { advanceSeq, nodeSeqTracker, resetSeq } from './seq.ts';
import { originOf, sessionServers } from './session-servers.ts';

const COLLECTION_SOURCE = {
  'agent-accounts': 'home-only',
  'board-tiles': 'home-only',
  'client-trust': 'home-only',
  'github-prs': 'home-only',
  hooks: 'home-only',
  machines: 'home-only',
  'my-prs': 'home-only',
  'pack-data': 'home-only',
  packs: 'home-only',
  'pr-flows': 'home-only',
  radar: 'home-only',
  'repository-clones': 'home-only',
  'review-state': 'every-server',
  'secret-approvals': 'home-only',
  secrets: 'home-only',
  'session-displays': 'every-server',
  'session-docs': 'every-server',
  'session-review': 'every-server',
  'session-wakes': 'every-server',
  sessions: 'every-server',
  settings: 'home-only',
  update: 'home-only',
  usage: 'home-only',
  verification: 'every-server',
  whiteboards: 'home-only',
} as const satisfies Record<CollectionName, 'every-server' | 'home-only'>;

type LegacyControlMessageHandler = (message: ServerMessage) => void;

let legacyHandler: LegacyControlMessageHandler | null = null;
let afterIngestHandler: LegacyControlMessageHandler | null = null;

function syncSeqFromMessage(message: ServerMessage): void {
  if (message.type === 'snapshot') {
    resetSeq(typeof message.seq === 'number' ? message.seq : 0);
    return;
  }
  if (typeof message.seq === 'number') {
    advanceSeq(message.seq);
  }
}

function syncNodeSeq(machineId: string, message: ServerMessage): void {
  const tracker = nodeSeqTracker(machineId);
  const seq = typeof message.seq === 'number' ? message.seq : null;
  if (message.type === 'snapshot') {
    tracker.reset(seq ?? 0);
    return;
  }
  if (seq !== null) tracker.advance(seq);
}

function deliver(message: ServerMessage, collectionNames: readonly CollectionName[], origin: MessageOrigin, syncSeq: () => void): 'collection' | 'legacy' {
  const { appliedCount, totalCount } = applyCollectionServerMessages(collectionNames, message, origin);
  syncSeq();
  const isApplied = appliedCount === totalCount && totalCount > 0;
  if (!isApplied) legacyHandler?.(message);
  afterIngestHandler?.(message);
  return isApplied ? 'collection' : 'legacy';
}

function collectionNamesOf(message: ServerMessage): readonly CollectionName[] {
  return SERVER_MESSAGE_CLASS[message.type] === 'collection' ? collectionNamesForServerMessage(message.type as CollectionServerMessageType) : [];
}

function dropDisplacedNodeSessions(message: ServerMessage): void {
  for (const id of sessionServers.noteHomeMessage(message)) {
    applyCollectionServerMessages(collectionNamesForServerMessage('session-removed'), { type: 'session-removed', id } as ServerMessage);
  }
}

export function ingestControlMessage(message: ServerMessage): 'collection' | 'legacy' {
  dropDisplacedNodeSessions(message);
  return deliver(message, collectionNamesOf(message), originOf(HOME_SERVER), () => syncSeqFromMessage(message));
}

export function ingestNodeMessage(machineId: string, message: ServerMessage): void {
  const admitted = sessionServers.admitNodeMessage(machineId, message);
  if (admitted === null) {
    syncNodeSeq(machineId, message);
    return;
  }
  const collectionNames = collectionNamesOf(admitted).filter((name) => COLLECTION_SOURCE[name] === 'every-server');
  deliver(admitted, collectionNames, originOf(machineId), () => syncNodeSeq(machineId, message));
}

export function forgetNodeSessions(machineId: string): void {
  sessionServers.release(machineId);
  const noRows: Extract<ServerMessage, { type: 'snapshot' }>['sessions'] = [];
  const emptyList = { type: 'snapshot', sessions: noRows } as ServerMessage;
  applyCollectionServerMessages(['sessions', 'session-wakes'], emptyList, originOf(machineId));
  applyCollectionServerMessages(['session-displays'], { type: 'session-displays-snapshot', sessions: {} } as ServerMessage, originOf(machineId));
  applyCollectionServerMessages(['session-docs'], { type: 'session-docs-snapshot', sessions: {} } as ServerMessage, originOf(machineId));
}

export function startIngest(
  onLegacyMessage: LegacyControlMessageHandler,
  onAfterIngest?: LegacyControlMessageHandler,
): void {
  legacyHandler = onLegacyMessage;
  afterIngestHandler = onAfterIngest ?? null;
  onControlMessage(ingestControlMessage);
}
