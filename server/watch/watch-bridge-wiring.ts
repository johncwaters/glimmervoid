import type { Session } from '../../session/sessions.ts';
import type { SpeechTranscribeReply } from '../../shared/contracts/speech.ts';
import { remoteRowIdOf, remoteRowOf } from '../../shared/session-link.ts';
import { hashSecret } from '../core/pairing-token.ts';
import { tagTokenOf } from '../core/telegram-inbound-core.ts';
import { createLinkedSessions } from '../machines/linked-sessions.ts';
import type { MachineWiring } from '../machines/machine-wiring.ts';
import { replyToSession } from '../session-reply.ts';
import type { WatchSessionRow } from './core/watch-bridge-core.ts';
import { createWatchBridge } from './watch-bridge.ts';

const MAX_WATCH_SLOT_ID_CHARS = 64;
const SHORT_ID_PREFIX = 'w:';
const SHORT_ID_HASH_CHARS = 16;

type WatchLocalSession = Pick<
  Session,
  'id' | 'name' | 'refocusTaskTitle' | 'state' | 'agentId' | '_conversationApproval' | 'noteOperatorChatSend' | 'answerConversationApproval' | 'noteOperatorDraft' | 'deliver'
>;

interface BackendWatchBridgeDeps {
  readConfig: () => unknown;
  occupiedPorts: () => readonly (number | null | undefined)[];
  sessions: ReadonlyMap<string, WatchLocalSession>;
  machines: {
    childMachines: Pick<MachineWiring['childMachines'], 'views' | 'ensureUp' | 'replyToSession'>;
    snapshotMessage: MachineWiring['snapshotMessage'];
  };
  transcribe: (wav: Uint8Array, language: string) => Promise<SpeechTranscribeReply>;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

function watchSlotIdFor(fullId: string, aliasMap: Map<string, string>): string {
  if (fullId.length <= MAX_WATCH_SLOT_ID_CHARS) return fullId;
  const alias = `${SHORT_ID_PREFIX}${hashSecret(fullId).slice(0, SHORT_ID_HASH_CHARS)}`;
  aliasMap.set(alias, fullId);
  return alias;
}

function listWatchSessions(
  sessions: ReadonlyMap<string, WatchLocalSession>,
  snapshotMessage: BackendWatchBridgeDeps['machines']['snapshotMessage'],
  aliasMap: Map<string, string>,
): WatchSessionRow[] {
  aliasMap.clear();
  const localRows: WatchSessionRow[] = [...sessions.values()].map((session) => ({
    id: watchSlotIdFor(session.id, aliasMap),
    name: session.refocusTaskTitle ?? session.name,
    state: session.state,
    agent: session.agentId,
  }));
  const linkedRows: WatchSessionRow[] = (snapshotMessage()?.machines ?? [])
    .filter(({ machine }) => machine.state === 'connected')
    .flatMap(({ machine, sessions: remoteSessions }) => remoteSessions.map((remoteSession) => {
      const fullId = remoteRowIdOf(machine.id, remoteSession.id);
      return {
        id: watchSlotIdFor(fullId, aliasMap),
        name: `${machine.name}: ${remoteSession.name}`,
        state: remoteSession.state,
        agent: remoteSession.agent,
      };
    }));
  return [...localRows, ...linkedRows];
}

function isLinkedReplyAccepted(message: string): boolean {
  return message.startsWith('Sent to ') || message.startsWith('Answered ');
}

function askTokenFor(askId: string | null | undefined): string | null {
  return askId ? tagTokenOf(askId) : null;
}

async function deliverWatchReply(
  sessions: ReadonlyMap<string, WatchLocalSession>,
  linkedSessions: ReturnType<typeof createLinkedSessions>,
  aliasMap: Map<string, string>,
  sessionId: string,
  text: string,
): Promise<{ ok: boolean; error?: string }> {
  const resolvedId = aliasMap.get(sessionId) ?? sessionId;
  const localSession = sessions.get(resolvedId);
  if (localSession !== undefined) {
    const outcome = replyToSession(localSession as Session, {
      text,
      askToken: askTokenFor(localSession._conversationApproval?.requestId),
    });
    if (outcome.kind === 'sent' || outcome.kind === 'answered') return { ok: true };
    return { ok: false, error: outcome.kind === 'not-taken' ? outcome.reason : outcome.kind };
  }
  if (remoteRowOf(resolvedId) === null) return { ok: false, error: 'session not found' };
  const target = linkedSessions.list().find((candidate) => candidate.id === resolvedId);
  if (target === undefined) return { ok: false, error: 'session not found' };
  const message = await linkedSessions.reply(target, {
    text,
    askToken: askTokenFor(linkedSessions.heldAskIdOf(resolvedId)),
  });
  return isLinkedReplyAccepted(message) ? { ok: true } : { ok: false, error: message };
}

export function createBackendWatchBridge(deps: BackendWatchBridgeDeps) {
  const linkedSessions = createLinkedSessions({
    childMachines: deps.machines.childMachines as MachineWiring['childMachines'],
    snapshotMessage: deps.machines.snapshotMessage,
  });
  const aliasMap = new Map<string, string>();
  return createWatchBridge({
    readConfig: deps.readConfig,
    occupiedPorts: deps.occupiedPorts,
    listSessions: () => listWatchSessions(deps.sessions, deps.machines.snapshotMessage, aliasMap),
    transcribe: deps.transcribe,
    deliverReply: (sessionId, text) => deliverWatchReply(deps.sessions, linkedSessions, aliasMap, sessionId, text),
    logger: deps.logger ?? console,
  });
}
