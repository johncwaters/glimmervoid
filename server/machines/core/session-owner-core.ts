import type { SessionSummary } from '../../../shared/contracts/machines.ts';

function createSessionOwners() {
  const ownerBySessionId = new Map<string, string>();

  function release(machineId: string, keptIds: ReadonlySet<string> = new Set()): void {
    for (const [sessionId, ownerId] of ownerBySessionId) {
      if (ownerId === machineId && !keptIds.has(sessionId)) ownerBySessionId.delete(sessionId);
    }
  }

  function ownRowsOf(machineId: string, sessions: readonly SessionSummary[]): SessionSummary[] {
    release(machineId, new Set(sessions.map(({ id }) => id)));
    return sessions.filter(({ id }) => {
      if (!ownerBySessionId.has(id)) ownerBySessionId.set(id, machineId);
      return ownerBySessionId.get(id) === machineId;
    });
  }

  const isOwnedBy = (machineId: string, sessionId: string): boolean => ownerBySessionId.get(sessionId) === machineId;

  return { isOwnedBy, ownRowsOf, release };
}

export { createSessionOwners };
