import { CONTROL_ROUTE, MACHINE_EGRESS_ROUTE, MACHINE_EGRESS_SOCKET_SUFFIX, MACHINE_FEED_ROUTE, MACHINE_HAND_ROUTE, PAGE_TOKEN_QUERY_NAME, TERMINAL_ROUTE_PREFIX } from '../../shared/contracts/machines.ts';
import { TRANSFER_PATH } from '../../shared/contracts/transfer-messages.ts';
import { isLoopbackHost } from './remote-config.ts';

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

type MachineUpgradeRoute = 'machine-feed' | 'machine-hand' | 'machine-egress';
type UpgradeRoute = 'control' | 'data' | 'transfer' | MachineUpgradeRoute | 'unknown';

function isMachineUpgradeRoute(route: UpgradeRoute): route is MachineUpgradeRoute {
  return route === 'machine-feed' || route === 'machine-hand' || route === 'machine-egress';
}

function refusedUpgradeStatus({ route, trust, isAllowed, isRetiredHub }: { route: UpgradeRoute; trust: 'local' | 'remote'; isAllowed: boolean; isRetiredHub: boolean }): string | null {
  if (!isAllowed || (isMachineUpgradeRoute(route) && trust !== 'remote')) return '401 Unauthorized';
  return route === 'control' && isRetiredHub ? '410 Gone' : null;
}

function classifyUpgradePath(rawUrl: unknown): UpgradeRoute {
  const pathname = upgradePathname(rawUrl);
  if (pathname === CONTROL_ROUTE) return 'control';
  if (pathname === TRANSFER_PATH) return 'transfer';
  if (pathname === MACHINE_FEED_ROUTE) return 'machine-feed';
  if (pathname === MACHINE_HAND_ROUTE) return 'machine-hand';
  if (pathname.startsWith(`${MACHINE_EGRESS_ROUTE}/`) && pathname.endsWith(MACHINE_EGRESS_SOCKET_SUFFIX)) return 'machine-egress';
  if (pathname.startsWith(TERMINAL_ROUTE_PREFIX)) return 'data';
  return 'unknown';
}

function dataSessionIdFromUrl(rawUrl: unknown): string | null {
  const pathname = upgradePathname(rawUrl);
  if (!pathname.startsWith(TERMINAL_ROUTE_PREFIX)) return null;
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
    if (pair.slice(0, eq) !== PAGE_TOKEN_QUERY_NAME) continue;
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

function webOriginOf(originHeader: string | undefined): string | null {
  const parsed = originHeader ? URL.parse(originHeader) : null;
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  return parsed.origin;
}

export { classifyUpgradePath, dataSessionIdFromUrl, isMachineUpgradeRoute, isSameMachineViewer, refusedUpgradeStatus, upgradeTokenFromUrl, webOriginOf };
export type { MachineUpgradeRoute };
