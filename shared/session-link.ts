const SESSION_HASH_PREFIX = '#session/';

export function sessionHash(sessionId: string): string {
  return `${SESSION_HASH_PREFIX}${encodeURIComponent(sessionId)}`;
}

export function sessionIdOfHash(hash: string): string | null {
  if (!hash.startsWith(SESSION_HASH_PREFIX)) return null;
  try {
    return decodeURIComponent(hash.slice(SESSION_HASH_PREFIX.length)) || null;
  } catch {
    return null;
  }
}
