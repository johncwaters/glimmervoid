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

  try {
    const url = new URL(target.includes('://') ? target.replace(/^https\+insecure:/, 'https:') : `http://${target}`);
    const host = url.hostname;
    const literalAddress = host.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(host);
    if (literalAddress && !isLoopbackHost(host) && host !== '0.0.0.0' && host !== '[::]' && !host.startsWith('[::ffff:7f')) return null;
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
    .filter((tcpHandler) => isRecord(tcpHandler) && typeof tcpHandler.TCPForward === 'string' && portOfProxyTarget(tcpHandler.TCPForward) === remotePort)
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

export function checkPrivateServe(serveStatus: unknown, publicHost: string, localPort: number, remotePort: number): string | null {
  if (!isRecord(serveStatus) || !isRecord(serveStatus.TCP) || !isRecord(serveStatus.Web)) return 'Missing Tailscale HTTPS configuration.';
  const local = reachOf(serveStatus, localPort);
  if (local.tcpForwardCount || local.webHandlerCount) return 'A Tailscale handler exposes the local Glimmervoid listener.';
  const remote = reachOf(serveStatus, remotePort);
  if (remote.tcpForwardCount || remote.webHandlerCount !== 1) return 'Expected one HTTP proxy and no TCP forwards to the remote listener.';
  const hostPort = publicHost.includes(':') ? publicHost : `${publicHost}:443`;
  const port = portOfHostPort(hostPort);
  const tcp = port === null ? null : serveStatus.TCP[port];
  const web = serveStatus.Web[hostPort];
  if (!isRecord(tcp) || tcp.HTTPS !== true || !isRecord(web) || !isRecord(web.Handlers)) return 'No HTTPS handler for remote.publicHost.';
  return checkPrivateHost(web.Handlers, remotePort, serveStatus.AllowFunnel, hostPort);
}

function checkPrivateHost(handlers: Record<string, unknown>, remotePort: number, funnel: unknown, hostPort: string): string | null {
  const root = handlers['/'];
  if (!isRecord(root) || root.Proxy !== `http://127.0.0.1:${remotePort}` || Object.keys(handlers).length !== 1) return 'Expected a dedicated HTTPS host proxying / to the paired listener.';
  if (funnel != null && (!isRecord(funnel) || (hostPort in funnel && funnel[hostPort] !== false))) return 'Cannot confirm Funnel is off for Glimmervoid.';
  return null;
}
