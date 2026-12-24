const SESSION_HASH_PREFIX = '#session/';

export function sessionHash(sessionId: string): string {
  return `${SESSION_HASH_PREFIX}${encodeURIComponent(sessionId)}`;
}

const PLAIN_SESSION_ID = /^[a-z0-9][a-z0-9_-]*$/i;

export function isPlainSessionId(sessionId: string): boolean {
  return PLAIN_SESSION_ID.test(sessionId);
}

const REMOTE_ROW_ID = /^remote:([^:]+):(.+)$/su;

export function remoteRowIdOf(machineId: string, sessionId: string): string {
  return `remote:${machineId}:${sessionId}`;
}

export function remoteRowOf(rowId: string): { machineId: string; sessionId: string } | null {
  const [, machineId, sessionId] = REMOTE_ROW_ID.exec(rowId) ?? [];
  return machineId === undefined || sessionId === undefined ? null : { machineId, sessionId };
}

export function sessionIdOfHash(hash: string): string | null {
  if (!hash.startsWith(SESSION_HASH_PREFIX)) return null;
  try {
    return decodeURIComponent(hash.slice(SESSION_HASH_PREFIX.length)) || null;
  } catch {
    return null;
  }
}
