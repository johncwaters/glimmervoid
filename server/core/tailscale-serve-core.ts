import { isRecord } from '../../shared/coerce.ts';
import { isLoopbackHost } from './remote-config.ts';

export type ServeTrust = { isTrusted: boolean; reason: string };

type ServeReach = { webHandlerCount: number; tcpForwardCount: number };

const DEFAULT_PORT_BY_SCHEME: Record<string, number> = { 'http:': 80, 'https:': 443 };

function portOfHostPort(hostPort: string): number | null {
  const portText = hostPort.slice(hostPort.lastIndexOf(':') + 1);
  return /^\d+$/.test(portText) ? Number.parseInt(portText, 10) : null;
}

function portOfProxyTarget(proxyTarget: string): number | null {
  const target = proxyTarget.trim();
  if (/^\d+$/.test(target)) return Number.parseInt(target, 10);
  if (!target.includes('://')) return portOfHostPort(target);
  try {
    const url = new URL(target.replace(/^https\+insecure:/, 'https:'));
    if (url.port !== '') return Number.parseInt(url.port, 10);
    return DEFAULT_PORT_BY_SCHEME[url.protocol] ?? null;
  } catch {
    return null;
  }
}

function recordValues(value: unknown): unknown[] {
  return isRecord(value) ? Object.values(value) : [];
}

function reachOf(serveConfig: unknown, remotePort: number): ServeReach {
  if (!isRecord(serveConfig)) return { webHandlerCount: 0, tcpForwardCount: 0 };
  const tcpForwardCount = recordValues(serveConfig.TCP)
    .filter((tcpHandler) => isRecord(tcpHandler) && typeof tcpHandler.TCPForward === 'string' && portOfHostPort(tcpHandler.TCPForward) === remotePort)
    .length;
  const webHandlerCount = recordValues(serveConfig.Web)
    .flatMap((webServer) => (isRecord(webServer) ? recordValues(webServer.Handlers) : []))
    .filter((httpHandler) => isRecord(httpHandler) && typeof httpHandler.Proxy === 'string' && portOfProxyTarget(httpHandler.Proxy) === remotePort)
    .length;
  const nestedConfigs = [...recordValues(serveConfig.Services), ...recordValues(serveConfig.Foreground)];
  return nestedConfigs.map((nestedConfig) => reachOf(nestedConfig, remotePort)).reduce(
    (total, nested) => ({ webHandlerCount: total.webHandlerCount + nested.webHandlerCount, tcpForwardCount: total.tcpForwardCount + nested.tcpForwardCount }),
    { webHandlerCount, tcpForwardCount },
  );
}

export function decideServeTrust({ serveStatus, remotePort, bindHost }: { serveStatus: unknown; remotePort: number; bindHost: string }): ServeTrust {
  if (!isLoopbackHost(bindHost)) return { isTrusted: false, reason: `the remote listener binds ${bindHost}, so other machines can reach it without Tailscale` };
  const reach = reachOf(serveStatus, remotePort);
  if (reach.tcpForwardCount > 0) return { isTrusted: false, reason: `a tailscale serve TCP forward reaches port ${remotePort}, and Tailscale passes its headers through unchecked` };
  if (reach.webHandlerCount === 0) return { isTrusted: false, reason: `no tailscale serve web handler proxies to port ${remotePort}` };
  return { isTrusted: true, reason: `tailscale serve proxies to port ${remotePort} and sets the login header itself` };
}
