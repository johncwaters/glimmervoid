const MAX_TRACKED_CLIENTS_PER_SESSION = 64;

export interface TerminalInputDeduper {
  accept(clientId: string, seq: number): boolean;
}

export function createTerminalInputDeduper(maxClients: number = MAX_TRACKED_CLIENTS_PER_SESSION): TerminalInputDeduper {
  const lastSeqByClientId = new Map<string, number>();

  function accept(clientId: string, seq: number): boolean {
    const previousSeq = lastSeqByClientId.get(clientId);
    if (previousSeq !== undefined && seq <= previousSeq) return false;
    lastSeqByClientId.delete(clientId);
    lastSeqByClientId.set(clientId, seq);
    if (lastSeqByClientId.size <= maxClients) return true;
    const oldestClientId = lastSeqByClientId.keys().next().value;
    if (oldestClientId !== undefined) lastSeqByClientId.delete(oldestClientId);
    return true;
  }

  return { accept };
}
