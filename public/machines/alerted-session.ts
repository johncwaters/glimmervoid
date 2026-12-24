import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { remoteRowIdOf, remoteRowOf } from '#shared/session-link.ts';
import { sessionName, sessionUIs } from '../session-card/card-registry.ts';
import { HOME_SERVER } from '../server-url.ts';
import { linkedMachines } from '../state/collections/machines.ts';
import { sessionServers } from '../state/session-servers.ts';

export function rowIdOfSession(sessionId: string | null): string | null {
  if (sessionId === null) return null;
  const server = sessionServers.serverOf(sessionId);
  return server === HOME_SERVER ? sessionId : remoteRowIdOf(server, sessionId);
}

export function sessionIdOfRow(rowId: string): string {
  const remote = remoteRowOf(rowId);
  return remote !== null && rowIdOfSession(remote.sessionId) === rowId ? remote.sessionId : rowId;
}

export function alertedSessionName(rowId: string): string | null {
  const remote = remoteRowOf(rowId);
  if (remote === null) {
    const sessionUi = sessionUIs.get(rowId);
    return sessionUi ? sessionName(sessionUi) : null;
  }
  const linked = linkedMachines().find(({ machine }) => machine.id === remote.machineId);
  const row = linked?.sessions.find(({ id }) => id === remote.sessionId);
  return linked && row ? `${linked.machine.name}: ${row.name}` : null;
}

export function settledRowIdsOf(message: ServerMessage): string[] {
  if (message.type !== 'machine-changed') return [];
  const settledRows = message.changed.filter(({ needsOperator, unseenOutcome }) => !needsOperator && unseenOutcome === null);
  return [...settledRows.map(({ id }) => id), ...message.removedIds].map((sessionId) => remoteRowIdOf(message.machine.id, sessionId));
}
