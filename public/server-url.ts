import { offlinePageKind } from './offline-page-kind-core.ts';

function resolveAgainstPage(pathOrUrl: string): URL {
  return new URL(pathOrUrl.replace(/^\/+/, ''), location.href);
}

export function serverUrl(pathOrUrl: string): string {
  return resolveAgainstPage(pathOrUrl).href;
}

export function serverSocketUrl(path: string): string {
  const socketUrl = resolveAgainstPage(path);
  socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  return socketUrl.href;
}

export function serviceWorkerUrl(): string {
  return serverUrl(`service-worker.js?page=${offlinePageKind(location.hostname)}`);
}
