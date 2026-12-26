import type { Server } from 'node:http';
import path from 'node:path';
import { clock } from '../../shared/clock.ts';
import { errorMessage } from '../../shared/text.ts';
import { keeperScopeLaunch } from '../systemd-user.ts';
import { connectTerminalKeeper, isTerminalKeeperRunning } from './keeper-client.ts';
import type { TerminalKeeperClient } from './keeper-client.ts';

interface TerminalKeeperConnection {
  connect(): Promise<TerminalKeeperClient | null>;
  stop(): Promise<void>;
}

const KEEPER_RETRY_MS = 60_000;

async function connectToEmptyKeeper(stateDir: string): Promise<TerminalKeeperClient | null> {
  const place = { stateDir, wrapLaunch: keeperScopeLaunch };
  const client = await connectTerminalKeeper(place);
  if (client === null || client.kept().length === 0) return client;
  await client.endAll();
  return connectTerminalKeeper(place);
}

function createTerminalKeeperConnection({ keepersFolder, dashboardServer }: { keepersFolder: string; dashboardServer: Server | null }): TerminalKeeperConnection {
  let connecting: Promise<TerminalKeeperClient | null> | null = null;
  let endingLeftovers: Promise<void> = Promise.resolve();
  let retryAtMs = 0;
  let isStopped = false;

  function stateDirOfBoundPort(): string | null {
    const address = dashboardServer?.address() ?? null;
    return address === null || typeof address === 'string' ? null : path.join(keepersFolder, String(address.port));
  }

  async function open(stateDir: string): Promise<TerminalKeeperClient | null> {
    const client = await connectToEmptyKeeper(stateDir);
    client?.onClose(() => { connecting = null; });
    if (client !== null) return client;
    connecting = null;
    retryAtMs = clock.nowMs() + KEEPER_RETRY_MS;
    return null;
  }

  async function connect(): Promise<TerminalKeeperClient | null> {
    const stateDir = stateDirOfBoundPort();
    if (isStopped || stateDir === null || clock.nowMs() < retryAtMs) return null;
    connecting ??= open(stateDir);
    return connecting;
  }

  async function endLeftovers(): Promise<void> {
    const stateDir = stateDirOfBoundPort();
    if (stateDir !== null && await isTerminalKeeperRunning(stateDir)) await connect();
  }

  function endLeftoversOnListen(): void {
    endingLeftovers = endLeftovers().catch((error: unknown) => console.warn(`[terminal-keeper] could not look for one left running: ${errorMessage(error)}`));
  }

  dashboardServer?.once('listening', endLeftoversOnListen);

  return {
    connect,
    async stop() {
      dashboardServer?.off('listening', endLeftoversOnListen);
      await endingLeftovers;
      isStopped = true;
      const client = await connecting;
      await client?.endAll();
    },
  };
}

export { createTerminalKeeperConnection };
