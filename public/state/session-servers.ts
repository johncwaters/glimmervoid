import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';
import { linkedMachines, onMachinesApplied } from './collections/machines.ts';
import type { MessageOrigin } from './define-collection.ts';
import { createSessionServers } from './session-servers-core.ts';

const MACHINE_LIST_MESSAGES: ReadonlySet<ServerMessage['type']> = new Set(['machines-snapshot', 'machine-changed', 'machine-removed']);

export const sessionServers = createSessionServers();

export function originOf(server: ServerKey): MessageOrigin {
  return { server, isHeldByAnother: (sessionId) => sessionServers.isHeldByAnother(server, sessionId) };
}

export function isHomeSession(sessionId: string): boolean {
  return sessionServers.serverOf(sessionId) === HOME_SERVER;
}

export function machineNameOf(machineId: string): string {
  return linkedMachines().find(({ machine }) => machine.id === machineId)?.machine.name ?? 'A linked machine';
}

export function machineNameOfSession(sessionId: string): string | null {
  const server = sessionServers.serverOf(sessionId);
  return server === HOME_SERVER ? null : machineNameOf(server);
}

onMachinesApplied((message) => {
  if (!MACHINE_LIST_MESSAGES.has(message.type)) return;
  sessionServers.listMachineSessions(linkedMachines().map(({ machine, sessions }) => ({ machineId: machine.id, sessionIds: sessions.map(({ id }) => id) })));
});
