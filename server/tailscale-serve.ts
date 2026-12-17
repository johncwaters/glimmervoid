import os from 'node:os';
import { runCommandSafely } from './child-process-safe.ts';
import { decideServeTrust } from './core/tailscale-serve-core.ts';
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

async function readServeTrust(remotePort: number, bindHost: string): Promise<ServeTrust> {
  const statusRun = await runCommandSafely('tailscale', ['serve', 'status', '--json'], { cwd: os.homedir(), env: process.env, timeoutMs: SERVE_STATUS_TIMEOUT_MS, maxBufferBytes: SERVE_STATUS_MAX_BYTES });
  if (statusRun.failureCode === 'ENOENT') return { isTrusted: false, reason: 'the tailscale command is not on PATH' };
  if (!statusRun.ok) return { isTrusted: false, reason: `tailscale serve status could not be read: ${statusRun.stderr.trim() || 'no output'}` };
  try {
    return decideServeTrust({ serveStatus: JSON.parse(statusRun.stdout || '{}'), remotePort, bindHost });
  } catch {
    return { isTrusted: false, reason: 'tailscale serve status was not JSON' };
  }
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

export { createTailscaleServeWatch };
export type { TailscaleServeWatch };
