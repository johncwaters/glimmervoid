import { once } from 'node:events';
import type { Server } from 'node:http';
import path from 'node:path';
import { clock } from '../../shared/clock.ts';
import { HOME_OWNER_KEEPER_FOLDER_NAME } from '../../shared/contracts/terminal-keeper.ts';
import { errorMessage } from '../../shared/text.ts';
import { keeperScopeLaunch } from '../systemd-user.ts';
import { connectTerminalKeeper, isTerminalKeeperRunning } from './keeper-client.ts';
import type { TerminalKeeperClient } from './keeper-client.ts';
import { takeOverKept } from './take-over-kept.ts';
import type { Session } from '../sessions.ts';

interface TerminalKeeperConnection {
  connect(): Promise<TerminalKeeperClient | null>;
  doorPort(): number | null;
  takeOverRunning(sessionById: ReadonlyMap<string, Session>): Promise<void>;
  holdAgents(): Promise<void>;
  stop(options?: { keepsAgents: boolean }): Promise<void>;
}

interface TerminalKeeperConnectionOptions {
  keepersFolder: string;
  ownsHome: boolean;
  dashboardServer: Server | null;
  agentServer: Server;
}

const KEEPER_RETRY_MS = 60_000;

function boundPortOf(server: Server | null): number | null {
  const address = server?.address() ?? null;
  return address === null || typeof address === 'string' ? null : address.port;
}

async function listeningPortOf(server: Server): Promise<number> {
  if (!server.listening) await once(server, 'listening');
  return boundPortOf(server) ?? Promise.reject(new Error('the agent endpoint has no port'));
}

function createTerminalKeeperConnection({ keepersFolder, ownsHome, dashboardServer, agentServer }: TerminalKeeperConnectionOptions): TerminalKeeperConnection {
  let connecting: Promise<TerminalKeeperClient | null> | null = null;
  let sessionsToTakeOver: ReadonlyMap<string, Session> = new Map();
  let retryAtMs = 0;
  let doorPort: number | null = null;
  let isStopped = false;

  function stateDirOnceListening(): string | null {
    const port = boundPortOf(dashboardServer);
    if (port === null) return null;
    return path.join(keepersFolder, ownsHome ? HOME_OWNER_KEEPER_FOLDER_NAME : String(port));
  }

  async function open(stateDir: string): Promise<TerminalKeeperClient | null> {
    const client = await connectTerminalKeeper({ stateDir, wrapLaunch: keeperScopeLaunch });
    if (client !== null) {
      client.onClose(() => {
        connecting = null;
        doorPort = null;
      });
      await takeOverKept(client, sessionsToTakeOver, () => isStopped);
      if (isStopped) return client;
      client.serveAgents(await listeningPortOf(agentServer));
      doorPort = client.doorPort;
      return client;
    }
    connecting = null;
    retryAtMs = clock.nowMs() + KEEPER_RETRY_MS;
    return null;
  }

  async function connect(): Promise<TerminalKeeperClient | null> {
    const stateDir = stateDirOnceListening();
    if (isStopped || stateDir === null || clock.nowMs() < retryAtMs) return null;
    connecting ??= open(stateDir);
    return connecting;
  }

  async function takeOverRunning(sessionById: ReadonlyMap<string, Session>): Promise<void> {
    sessionsToTakeOver = sessionById;
    try {
      const stateDir = stateDirOnceListening();
      if (stateDir !== null && await isTerminalKeeperRunning(stateDir)) await connect();
    } catch (error) {
      console.warn(`[terminal-keeper] could not look for one left running: ${errorMessage(error)}`);
    }
  }

  return {
    connect,
    doorPort: () => doorPort,
    takeOverRunning,
    async holdAgents() {
      if (doorPort === null) return;
      const client = await connecting;
      agentServer.prependListener('request', (_call, answer) => { answer.setHeader('Connection', 'close'); });
      const held = client?.holdAgents();
      agentServer.closeIdleConnections();
      await held;
    },
    async stop({ keepsAgents } = { keepsAgents: false }) {
      isStopped = true;
      const client = await connecting;
      if (keepsAgents) await client?.leave();
      if (!keepsAgents) await client?.endAll();
    },
  };
}

export { createTerminalKeeperConnection };
