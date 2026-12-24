import { offlinePageKind } from './offline-page-kind-core.ts';
import { HOME_SERVER } from './server-key-core.ts';
import type { ServerKey } from './server-key-core.ts';

export { HOME_SERVER };
export type { ServerKey };

const PATH_OUT_OF_ITS_FOLDER = /^[a-z][a-z0-9+.-]*:|\\|(^|\/)(\.|%2e){2}(\/|$|\?|#)/i;
const NO_PAGE_URL = 'about:blank';

const forwardingPathByMachineId = new Map<string, string>();

export function setForwardingPath(machineId: string, path: string | null): void {
  if (path === null) {
    forwardingPathByMachineId.delete(machineId);
    return;
  }
  forwardingPathByMachineId.set(machineId, path);
}

function resolveAgainstPage(pathOrUrl: string): URL {
  return new URL(pathOrUrl.replace(/^\/+/, ''), location.href);
}

function resolveOnMachine(pathOrUrl: string, machineId: string): URL | null {
  const forwardingPath = forwardingPathByMachineId.get(machineId);
  if (forwardingPath === undefined || PATH_OUT_OF_ITS_FOLDER.test(pathOrUrl)) return null;
  const folderUrl = resolveAgainstPage(forwardingPath);
  const machineUrl = new URL(`./${pathOrUrl.replace(/^\/+/, '')}`, folderUrl);
  return machineUrl.href.startsWith(folderUrl.href) ? machineUrl : null;
}

export function serverUrl(pathOrUrl: string, server: ServerKey = HOME_SERVER): string {
  if (server === HOME_SERVER) return resolveAgainstPage(pathOrUrl).href;
  return resolveOnMachine(pathOrUrl, server)?.href ?? NO_PAGE_URL;
}

export function serverSocketUrl(path: string, server: ServerKey = HOME_SERVER): string {
  const socketUrl = server === HOME_SERVER ? resolveAgainstPage(path) : resolveOnMachine(path, server);
  if (socketUrl === null) throw new Error('This machine has no forwarding path.');
  socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  return socketUrl.href;
}

export function serviceWorkerUrl(): string {
  return serverUrl(`service-worker.js?page=${offlinePageKind(location.hostname)}`);
}
