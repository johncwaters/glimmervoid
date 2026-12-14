import { TRANSFER_PATH } from '../../shared/contracts/transfer-messages.ts';
import { isLoopbackHost } from './remote-config.ts';

const DATA_PATH_PREFIX = '/terminals/';
const IPV4_MAPPED_PREFIX = '::ffff:';

interface TerminalViewerFacts {
  trust: 'local' | 'remote';
  peerAddress: string | undefined;
  hostHeader: string | undefined;
}

function upgradePathname(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const queryOrFragmentAt = rawUrl.search(/[?#]/);
  if (queryOrFragmentAt === -1) return rawUrl;
  return rawUrl.slice(0, queryOrFragmentAt);
}

function classifyUpgradePath(rawUrl: unknown): 'control' | 'data' | 'transfer' | 'unknown' {
  const pathname = upgradePathname(rawUrl);
  if (pathname === '/control') return 'control';
  if (pathname === TRANSFER_PATH) return 'transfer';
  if (pathname.startsWith(DATA_PATH_PREFIX)) return 'data';
  return 'unknown';
}

function dataSessionIdFromUrl(rawUrl: unknown): string | null {
  const pathname = upgradePathname(rawUrl);
  if (!pathname.startsWith(DATA_PATH_PREFIX)) return null;
  const encodedId = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (!encodedId) return null;
  try {
    return decodeURIComponent(encodedId);
  } catch {
    return null;
  }
}

function upgradeTokenFromUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const queryAt = rawUrl.indexOf('?');
  if (queryAt === -1) return null;
  const query = rawUrl.slice(queryAt + 1).split('#')[0];
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    if (pair.slice(0, eq) !== 'token') continue;
    try {
      return decodeURIComponent(pair.slice(eq + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function isLoopbackPeerAddress(peerAddress: string | undefined): boolean {
  if (peerAddress === undefined) return false;
  const withoutMappedPrefix = peerAddress.startsWith(IPV4_MAPPED_PREFIX) ? peerAddress.slice(IPV4_MAPPED_PREFIX.length) : peerAddress;
  return isLoopbackHost(withoutMappedPrefix);
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined || hostHeader === '') return false;
  const parsedHost = URL.parse(`http://${hostHeader}`);
  return parsedHost !== null && isLoopbackHost(parsedHost.hostname);
}

function isSameMachineViewer({ trust, peerAddress, hostHeader }: TerminalViewerFacts): boolean {
  return trust === 'local' && isLoopbackPeerAddress(peerAddress) && isLoopbackHostHeader(hostHeader);
}

export { classifyUpgradePath, dataSessionIdFromUrl, isSameMachineViewer, upgradeTokenFromUrl };
