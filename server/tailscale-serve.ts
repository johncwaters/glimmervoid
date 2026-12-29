import os from 'node:os';
import { runCommandSafely } from './child-process-safe.ts';
import { checkPrivateServe, decideServeTrust } from './core/tailscale-serve-core.ts';
import type { ServeTrust } from './core/tailscale-serve-core.ts';

const SERVE_STATUS_INTERVAL_MS = 60_000;
const SERVE_STATUS_TIMEOUT_MS = 10_000;
const SERVE_STATUS_MAX_BYTES = 1024 * 1024;

interface TailscaleServeWatch {
  isTrusted(): boolean;
  confirmTrusted(): Promise<boolean>;
  refresh(): void;
  stop(): void;
}

interface TailscaleServeWatchOptions {
  remoteListenerPort: () => number | null;
  bindHost: string;
  log?: (message: string) => void;
}

const COMMAND_OPTIONS = { cwd: os.homedir(), env: process.env, timeoutMs: SERVE_STATUS_TIMEOUT_MS, maxBufferBytes: SERVE_STATUS_MAX_BYTES };

async function readServeStatus(): Promise<{ status: unknown } | { error: string }> {
  const serveStatus = await runCommandSafely('tailscale', ['serve', 'status', '--json'], COMMAND_OPTIONS);
  if (!serveStatus.ok) return { error: serveStatus.failureCode === 'ENOENT' ? 'the tailscale command is not on PATH' : 'tailscale serve status could not be read' };
  try {
    return { status: JSON.parse(serveStatus.stdout) };
  } catch {
    return { error: 'tailscale serve status was not JSON' };
  }
}

async function readServeTrust(remotePort: number, bindHost: string): Promise<ServeTrust> {
  const serveStatus = await readServeStatus();
  if ('error' in serveStatus) return { isTrusted: false, reason: serveStatus.error };
  return decideServeTrust({ serveStatus: serveStatus.status, remotePort, bindHost });
}

async function checkRemoteRouting(publicHost: string, localPort: number, remotePort: number): Promise<string | null> {
  const serveStatus = await readServeStatus();
  if ('error' in serveStatus) return serveStatus.error;
  const problem = checkPrivateServe(serveStatus.status, publicHost, localPort, remotePort);
  if (problem) return problem;
  const listeners = await runCommandSafely('ss', ['-H', '-ltn', `( sport = :${localPort} or sport = :${remotePort} )`], COMMAND_OPTIONS);
  if (!listeners.ok) return 'Could not verify Linux listener addresses with ss.';
  const addresses = listeners.stdout.trim().split('\n').map((line) => line.trim().split(/\s+/)[3]);
  const expected = new Set([`127.0.0.1:${localPort}`, `127.0.0.1:${remotePort}`]);
  if (expected.size !== 2 || addresses.length !== 2 || !addresses.every((address) => expected.delete(address))) return 'Both Glimmervoid listeners must bind only to 127.0.0.1.';
  return null;
}

function createTailscaleServeWatch({ remoteListenerPort, bindHost, log = console.log }: TailscaleServeWatchOptions): TailscaleServeWatch {
  let currentTrust: ServeTrust = { isTrusted: false, reason: 'tailscale serve status not read yet' };
  let isStopped = false;

  async function refresh(): Promise<boolean> {
    const remotePort = remoteListenerPort();
    if (remotePort === null) return false;
    const nextTrust = await readServeTrust(remotePort, bindHost);
    if (isStopped) return false;
    if (nextTrust.isTrusted !== currentTrust.isTrusted || nextTrust.reason !== currentTrust.reason) {
      log(`[remote] Tailscale login ${nextTrust.isTrusted ? 'trusted' : 'not trusted'}: ${nextTrust.reason}`);
    }
    currentTrust = nextTrust;
    return nextTrust.isTrusted;
  }

  const refreshLogged = () => { refresh().catch((error: unknown) => { log(`[remote] tailscale serve check failed: ${String(error)}`); }); };
  refreshLogged();
  const timer = setInterval(refreshLogged, SERVE_STATUS_INTERVAL_MS);
  timer.unref();

  return {
    isTrusted: () => currentTrust.isTrusted,
    confirmTrusted: refresh,
    refresh: refreshLogged,
    stop() {
      isStopped = true;
      clearInterval(timer);
    },
  };
}

export { checkRemoteRouting, createTailscaleServeWatch };
export type { TailscaleServeWatch };
