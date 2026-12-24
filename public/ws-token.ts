import { CONTROL_TOKEN_ROUTE, PAGE_TOKEN_QUERY_NAME } from '#shared/contracts/machines.ts';
import { HANDSHAKE_DEADLINE_MS } from './connection-supervisor-core.ts';
import { HOME_SERVER, serverUrl } from './server-url.ts';
import type { ServerKey } from './server-url.ts';

const tokenByServer = new Map<ServerKey, string>();
const inflightByServer = new Map<ServerKey, Promise<string>>();

export function pageToken(server: ServerKey = HOME_SERVER): string {
  return tokenByServer.get(server) ?? '';
}

async function fetchPageToken(server: ServerKey): Promise<string> {
  try {
    const response = await fetch(serverUrl(CONTROL_TOKEN_ROUTE, server), { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(HANDSHAKE_DEADLINE_MS) });
    const body = (response.ok ? await response.json() : null) as { token?: unknown } | null;
    return typeof body?.token === 'string' ? body.token : '';
  } catch {
    return '';
  }
}

export function loadPageToken(server: ServerKey = HOME_SERVER): Promise<string> {
  const known = pageToken(server);
  if (known) return Promise.resolve(known);
  const inflight = inflightByServer.get(server);
  if (inflight) return inflight;
  const load = fetchPageToken(server).then((token) => {
    if (inflightByServer.get(server) !== load) return '';
    inflightByServer.delete(server);
    tokenByServer.set(server, token);
    return token;
  });
  inflightByServer.set(server, load);
  return load;
}

export function clearPageToken(server: ServerKey = HOME_SERVER): void {
  tokenByServer.delete(server);
}

export function forgetServerToken(server: ServerKey): void {
  tokenByServer.delete(server);
  inflightByServer.delete(server);
}

export function withPageToken(pathAndSearch: string, server: ServerKey = HOME_SERVER): string {
  const token = pageToken(server);
  if (!token) return pathAndSearch;
  const separator = pathAndSearch.includes('?') ? '&' : '?';
  return `${pathAndSearch}${separator}${PAGE_TOKEN_QUERY_NAME}=${encodeURIComponent(token)}`;
}
