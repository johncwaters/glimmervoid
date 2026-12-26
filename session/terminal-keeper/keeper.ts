import crypto from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { holdHelperLock, publishHelperAddress, withdrawHelperAddress } from '../../server/detached-helper.ts';
import {
  TERMINAL_KEEPER_ADDRESS_FILE_NAME, TERMINAL_KEEPER_LOCK_FILE_NAME, TERMINAL_KEEPER_PROTOCOL_VERSION, terminalKeeperAuthorization, TerminalKeeperRequest,
} from '../../shared/contracts/terminal-keeper.ts';
import type { TerminalKeeperAddress } from '../../shared/contracts/terminal-keeper.ts';
import { errorMessage } from '../../shared/text.ts';
import { createAgentDoor } from './agent-door.ts';
import { createHeldTerminals } from './held-terminals.ts';

const LOOPBACK_HOST = '127.0.0.1';
const KEY_BYTES = 32;
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const REPLACED_CLOSE_CODE = 4002;
const SERVER_ABSENCE_LIMIT_MS = 600_000;
const REFUSAL = 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

interface KeeperOptions {
  key: string;
  stopping: AbortController;
}

interface KeeperLaunch {
  stateDir: string | null;
  absenceLimitMs?: number;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readRequest(message: Buffer): TerminalKeeperRequest | null {
  const request = TerminalKeeperRequest.safeParse(parseJson(message.toString('utf8')));
  if (request.success) return request.data;
  console.warn('[terminal-keeper] ignored a request it does not know');
  return null;
}

function isSameKey(offeredKey: string, expectedKey: string): boolean {
  const offered = Buffer.from(offeredKey);
  const expected = Buffer.from(expectedKey);
  return offered.length === expected.length && crypto.timingSafeEqual(offered, expected);
}

function listenForServers({ key, stopping }: KeeperOptions, onServer: (connection: WebSocket) => void) {
  const expectedAuthorization = terminalKeeperAuthorization(key);
  const connections = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const listener = http.createServer((_request, response) => { response.writeHead(404).end(); });
  listener.on('upgrade', (request, socket, head) => {
    const { origin, authorization = '' } = request.headers;
    if (stopping.signal.aborted || origin !== undefined || !isSameKey(authorization, expectedAuthorization)) {
      socket.on('error', () => socket.destroy());
      socket.end(REFUSAL);
      return;
    }
    connections.handleUpgrade(request, socket, head, onServer);
  });

  async function listen(): Promise<number> {
    await once(listener.listen(0, LOOPBACK_HOST), 'listening');
    const address = listener.address();
    if (address === null || typeof address === 'string') throw new Error('the terminal keeper has no port');
    return address.port;
  }

  function close(): void {
    for (const connection of connections.clients) connection.terminate();
    listener.close();
    listener.closeAllConnections();
  }

  return { listen, close };
}

function watchServerAbsence(limitMs: number, stopping: AbortController) {
  let currentLimit: AbortSignal | null = null;

  return {
    begin(): void {
      const limit = AbortSignal.timeout(limitMs);
      currentLimit = limit;
      limit.addEventListener('abort', () => {
        if (currentLimit !== limit) return;
        console.warn(`[terminal-keeper] no server for ${limitMs / 1000} seconds, ending its programs`);
        stopping.abort();
      });
    },
    end(): void {
      currentLimit = null;
    },
  };
}

function runLoggingFailure(handleMessage: () => void): void {
  try {
    handleMessage();
  } catch (error) {
    console.warn(`[terminal-keeper] a request failed: ${errorMessage(error)}`);
  }
}

function createTerminalKeeper({ key, stopping, absenceLimitMs }: KeeperOptions & { absenceLimitMs: number }) {
  let server: WebSocket | null = null;
  let isServerStoppingForGood = false;
  let doorPort = 0;
  const agentDoor = createAgentDoor();
  const sendToServer = (message: string | Buffer): void => {
    if (server?.readyState === WebSocket.OPEN) server.send(message);
  };
  const terminals = createHeldTerminals({ report: (message) => sendToServer(JSON.stringify(message)), sendBytes: sendToServer });
  const absence = watchServerAbsence(absenceLimitMs, stopping);

  function receive(message: Buffer, isBinary: boolean): void {
    if (isBinary) { terminals.handleTerminalBytes(message); return; }
    const request = readRequest(message);
    if (request === null) return;
    if (request.type === 'end-all') { stopping.abort(); return; }
    if (request.type === 'end-with-server') { isServerStoppingForGood = true; return; }
    if (request.type === 'serve-agents') { agentDoor.setServer(request.port); return; }
    if (request.type === 'hold-agents') {
      agentDoor.hold().then(() => sendToServer(JSON.stringify({ type: 'agents-held' })))
        .catch((error: unknown) => console.warn(`[terminal-keeper] calls could not be held: ${errorMessage(error)}`));
      return;
    }
    terminals.handleRequest(request);
  }

  function noteServerGone(): void {
    server = null;
    agentDoor.setServer(null);
    terminals.detachAll();
    if (isServerStoppingForGood || terminals.isEmpty()) stopping.abort();
    absence.begin();
  }

  function serve(connection: WebSocket): void {
    connection.on('error', (error) => console.warn(`[terminal-keeper] connection failed: ${error.message}`));
    server?.close(REPLACED_CLOSE_CODE, 'another server connected');
    server = connection;
    isServerStoppingForGood = false;
    absence.end();
    agentDoor.setServer(null);
    terminals.detachAll();
    connection.on('message', (message: Buffer, isBinary: boolean) => {
      if (server === connection) runLoggingFailure(() => receive(message, isBinary));
    });
    connection.on('close', () => { if (server === connection) noteServerGone(); });
    sendToServer(JSON.stringify({ type: 'terminals', doorPort, terminals: terminals.describeAll() }));
  }

  const listener = listenForServers({ key, stopping }, serve);

  async function listen(): Promise<number> {
    doorPort = await agentDoor.listen();
    absence.begin();
    return listener.listen();
  }

  async function close(): Promise<void> {
    await terminals.endAll();
    agentDoor.close();
    listener.close();
  }

  return { listen, close };
}

async function serveUntilStopped(stateDir: string, absenceLimitMs: number): Promise<void> {
  const stopping = new AbortController();
  const stop = (): void => stopping.abort();
  const stopped = once(stopping.signal, 'abort');
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const key = crypto.randomBytes(KEY_BYTES).toString('base64url');
  const keeper = createTerminalKeeper({ key, stopping, absenceLimitMs });
  const port = await keeper.listen();
  const addressPath = path.join(stateDir, TERMINAL_KEEPER_ADDRESS_FILE_NAME);
  const address = JSON.stringify({ protocolVersion: TERMINAL_KEEPER_PROTOCOL_VERSION, pid: process.pid, port, key } satisfies TerminalKeeperAddress);
  await publishHelperAddress(addressPath, address);
  process.stdout.write('ready\n');
  await stopped;
  await withdrawHelperAddress(addressPath, address);
  await keeper.close();
}

async function runTerminalKeeperCli({ stateDir, absenceLimitMs = SERVER_ABSENCE_LIMIT_MS }: KeeperLaunch): Promise<number> {
  if (stateDir === null) {
    console.error('terminal-keeper: --state must name the folder of the keeper');
    return 1;
  }
  const lock = holdHelperLock(path.join(stateDir, TERMINAL_KEEPER_LOCK_FILE_NAME));
  if (lock === 'held-elsewhere') return 0;
  if (lock === 'unlockable') {
    console.error('terminal-keeper: kernel file locks are unavailable');
    return 1;
  }
  await serveUntilStopped(stateDir, absenceLimitMs);
  return 0;
}

export { REPLACED_CLOSE_CODE, runTerminalKeeperCli };
