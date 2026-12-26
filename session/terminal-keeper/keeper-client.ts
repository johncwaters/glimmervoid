import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { WebSocket } from 'ws';
import { hasHelperStoppedWithin, inheritedEnvironment, isHelperRunning, spawnDetachedHelper } from '../../server/detached-helper.ts';
import { selfLaunch } from '../../server/runtime-paths.ts';
import {
  decodeTerminalBytes, TERMINAL_KEEPER_ADDRESS_FILE_NAME, TERMINAL_KEEPER_LOCK_FILE_NAME, TERMINAL_KEEPER_PROTOCOL_VERSION, TerminalKeeperAddress,
  terminalKeeperAuthorization, TerminalKeeperOfAnyProtocol, TerminalKeeperReport, TerminalKeeperRequest,
} from '../../shared/contracts/terminal-keeper.ts';
import type { KeptTerminal, TerminalExit } from '../../shared/contracts/terminal-keeper.ts';
import { errorMessage } from '../../shared/text.ts';
import { createKeeperTerminal } from './keeper-terminal.ts';
import type { KeeperTerminal, ProcessExit } from './keeper-terminal.ts';

type TerminalLaunch = Omit<Extract<TerminalKeeperRequest, { type: 'spawn' }>, 'type' | 'terminalId'>;
type TerminalIdentity = Pick<KeptTerminal, 'terminalId' | 'terminalNumber' | 'pid'> & Partial<Pick<KeptTerminal, 'readUpToOffset'>>;
type ConnectedTerminal = ReturnType<typeof createKeeperTerminal>;
type PendingSpawn = { resolve: (terminal: KeeperTerminal) => void; reject: (error: Error) => void };
type TerminalsReport = Extract<TerminalKeeperReport, { type: 'terminals' }>;
type SendToKeeper = (message: string | Buffer) => void;

interface TerminalKeeperClient {
  readonly pid: number;
  readonly doorPort: number;
  serveAgents(port: number): void;
  holdAgents(): Promise<void>;
  spawn(launch: TerminalLaunch): Promise<KeeperTerminal>;
  kept(): readonly KeptTerminal[];
  takeOver(terminalId: string): KeeperTerminal;
  end(terminalId: string): Promise<void>;
  leave(): Promise<void>;
  endWithServer(): void;
  endAll(): Promise<void>;
  onClose(listener: () => void): void;
}

interface KeeperPlace {
  stateDir: string;
  wrapLaunch?: (launchCommand: readonly string[]) => Promise<readonly string[]>;
}

const SMALL_YOUNG_HEAP_OPTION = '--max-semi-space-size=1';
const KEEPER_LOG_FILE_NAME = 'keeper.log';
const KEEPER_READY_TIMEOUT_MS = 10_000;
const KEEPER_STOP_TIMEOUT_MS = 15_000;
const CONNECT_ATTEMPTS = 2;
const HANGUP_SIGNAL_NUMBER = 1;
const KEEPER_GONE_EXIT: ProcessExit = { exitCode: 0, signal: HANGUP_SIGNAL_NUMBER };
const KEEPER_GONE_MESSAGE = 'the terminal keeper is gone';

function processExitOf({ exitCode, signal }: TerminalExit): ProcessExit {
  return { exitCode, signal: signal ?? undefined };
}

function createConnectedTerminals(send: SendToKeeper) {
  const connectedById = new Map<string, ConnectedTerminal>();
  const connectedByNumber = new Map<number, ConnectedTerminal>();

  function connect({ terminalId, terminalNumber, pid, readUpToOffset = 0 }: TerminalIdentity): KeeperTerminal {
    const connected = createKeeperTerminal({ pid, terminalId, terminalNumber, readUpToOffset, request: (message) => send(JSON.stringify(message)), sendBytes: send });
    connectedById.set(terminalId, connected);
    connectedByNumber.set(terminalNumber, connected);
    connected.terminal.onExit(() => {
      connectedById.delete(terminalId);
      connectedByNumber.delete(terminalNumber);
    });
    return connected.terminal;
  }

  function receiveOutput(message: Buffer): void {
    const output = decodeTerminalBytes(message);
    if (output?.kind !== 'output') return;
    connectedByNumber.get(output.terminalNumber)?.receiveOutput(output.offset, output.bytes);
  }

  return {
    connect,
    receiveOutput,
    receiveExit: (terminalId: string, exit: ProcessExit) => connectedById.get(terminalId)?.receiveExit(exit),
    endAll: (exit: ProcessExit) => {
      for (const connected of [...connectedById.values()]) connected.receiveExit(exit);
    },
  };
}

function createPendingSpawns() {
  const pendingSpawnsById = new Map<string, PendingSpawn>();

  function take(terminalId: string): PendingSpawn | undefined {
    const pendingSpawn = pendingSpawnsById.get(terminalId);
    pendingSpawnsById.delete(terminalId);
    return pendingSpawn;
  }

  return {
    take,
    add: (terminalId: string) => new Promise<KeeperTerminal>((resolve, reject) => {
      pendingSpawnsById.set(terminalId, { resolve, reject });
    }),
    rejectAll: (reason: string) => {
      for (const terminalId of [...pendingSpawnsById.keys()]) take(terminalId)?.reject(new Error(reason));
    },
  };
}

function requireOpen(socket: WebSocket): void {
  if (socket.readyState !== WebSocket.OPEN) throw new Error(KEEPER_GONE_MESSAGE);
}

async function closedAfter(socket: WebSocket, act: () => void): Promise<void> {
  const closed = once(socket, 'close');
  act();
  await closed;
}

function createAgentHold(socket: WebSocket, request: (message: TerminalKeeperRequest) => void) {
  let noteHeld = (): void => {};
  return {
    noteHeld: () => noteHeld(),
    async hold(): Promise<void> {
      if (socket.readyState !== WebSocket.OPEN) return;
      const held = new Promise<void>((resolve) => { noteHeld = resolve; });
      request({ type: 'hold-agents' });
      await held;
    },
  };
}

function createStopRequests(socket: WebSocket, request: (message: TerminalKeeperRequest) => void) {
  return {
    endWithServer: () => request({ type: 'end-with-server' }),
    async endAll(): Promise<void> {
      if (socket.readyState !== WebSocket.OPEN) return;
      await closedAfter(socket, () => request({ type: 'end-all' }));
    },
  };
}

function createClient(socket: WebSocket, pid: number, { doorPort, terminals: keptTerminals }: TerminalsReport): TerminalKeeperClient {
  const send: SendToKeeper = (message) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(message);
  };
  const request = (message: TerminalKeeperRequest): void => send(JSON.stringify(message));
  const terminals = createConnectedTerminals(send);
  const pendingSpawns = createPendingSpawns();
  let isLeaving = false;
  const agentHold = createAgentHold(socket, request);

  function handleReport(report: TerminalKeeperReport): void {
    if (report.type === 'spawned') pendingSpawns.take(report.terminalId)?.resolve(terminals.connect(report));
    if (report.type === 'spawn-failed') pendingSpawns.take(report.terminalId)?.reject(new Error(report.reason));
    if (report.type === 'agents-held') agentHold.noteHeld();
    if (report.type === 'exited') terminals.receiveExit(report.terminalId, processExitOf(report.exit));
  }

  socket.on('message', (message, isBinary) => {
    if (isBinary) terminals.receiveOutput(message);
    if (!isBinary) handleReport(TerminalKeeperReport.parse(JSON.parse(message.toString('utf8'))));
  });
  socket.on('error', (error) => console.warn(`[terminal-keeper] connection failed: ${error.message}`));
  socket.on('close', () => {
    pendingSpawns.rejectAll(KEEPER_GONE_MESSAGE);
    agentHold.noteHeld();
    if (!isLeaving) terminals.endAll(KEEPER_GONE_EXIT);
  });

  function takeOver(terminalId: string): KeeperTerminal {
    requireOpen(socket);
    const kept = keptTerminals.find((candidate) => candidate.terminalId === terminalId);
    if (kept === undefined) throw new Error('the terminal keeper holds no such terminal');
    const terminal = terminals.connect(kept);
    request({ type: 'attach', terminalId });
    return terminal;
  }

  return {
    pid,
    doorPort,
    serveAgents: (port) => request({ type: 'serve-agents', port }),
    holdAgents: agentHold.hold,
    async spawn(launch) {
      requireOpen(socket);
      const terminalId = randomUUID();
      const spawnRequest = TerminalKeeperRequest.parse({ type: 'spawn', terminalId, ...launch });
      const spawned = pendingSpawns.add(terminalId);
      request(spawnRequest);
      return spawned;
    },
    kept: () => keptTerminals,
    takeOver,
    async end(terminalId) {
      const terminal = takeOver(terminalId);
      const ended = new Promise<void>((resolve) => { terminal.onExit(() => resolve()); });
      terminal.onData(() => {});
      request({ type: 'end', terminalId });
      await ended;
    },
    async leave() {
      if (socket.readyState === WebSocket.CLOSED) return;
      isLeaving = true;
      await closedAfter(socket, () => socket.close());
    },
    ...createStopRequests(socket, request),
    onClose: (listener) => { socket.once('close', listener); },
  };
}

async function readAddressFile(stateDir: string): Promise<unknown> {
  return JSON.parse(await fsp.readFile(path.join(stateDir, TERMINAL_KEEPER_ADDRESS_FILE_NAME), 'utf8'));
}

async function readAddress(stateDir: string): Promise<TerminalKeeperAddress> {
  return TerminalKeeperAddress.parse(await readAddressFile(stateDir));
}

async function isTerminalKeeperRunning(stateDir: string): Promise<boolean> {
  const lockPath = path.join(stateDir, TERMINAL_KEEPER_LOCK_FILE_NAME);
  const hasLockFile = await fsp.access(lockPath).then(() => true, () => false);
  return hasLockFile && await isHelperRunning(lockPath);
}

async function endKeeperOfAnotherProtocol(stateDir: string, lockPath: string): Promise<void> {
  if (!await isHelperRunning(lockPath)) return;
  const { protocolVersion, pid } = TerminalKeeperOfAnyProtocol.parse(await readAddressFile(stateDir));
  if (protocolVersion === TERMINAL_KEEPER_PROTOCOL_VERSION) return;
  process.kill(pid, 'SIGTERM');
  if (!await hasHelperStoppedWithin(lockPath, KEEPER_STOP_TIMEOUT_MS)) throw new Error(`the keeper with protocol ${protocolVersion} did not stop`);
}

async function ensureTerminalKeeper({ stateDir, wrapLaunch = async (launchCommand) => launchCommand }: KeeperPlace): Promise<TerminalKeeperAddress> {
  const lockPath = path.join(stateDir, TERMINAL_KEEPER_LOCK_FILE_NAME);
  await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await endKeeperOfAnotherProtocol(stateDir, lockPath);
  if (await isHelperRunning(lockPath)) return readAddress(stateDir);
  await fsp.rm(path.join(stateDir, TERMINAL_KEEPER_ADDRESS_FILE_NAME), { force: true });
  await spawnDetachedHelper({
    stateDir,
    logFileName: KEEPER_LOG_FILE_NAME,
    launchCommand: await wrapLaunch([...selfLaunch('cli'), 'terminal-keeper', '--state', stateDir]),
    environment: { ...inheritedEnvironment(['XDG_RUNTIME_DIR']), NODE_OPTIONS: SMALL_YOUNG_HEAP_OPTION },
    announcesReadyWithinMs: KEEPER_READY_TIMEOUT_MS,
  });
  return readAddress(stateDir);
}

async function openClient({ pid, port, key }: TerminalKeeperAddress): Promise<TerminalKeeperClient> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: terminalKeeperAuthorization(key) } });
  const deadline = AbortSignal.timeout(KEEPER_READY_TIMEOUT_MS);
  try {
    const answer = await Promise.race([once(socket, 'message', { signal: deadline }), once(socket, 'close', { signal: deadline }).then(() => null)]);
    if (answer === null) throw new Error('the terminal keeper refused the connection');
    const report = TerminalKeeperReport.parse(JSON.parse(String(answer[0])));
    if (report.type !== 'terminals') throw new Error(`the terminal keeper greeted with ${report.type}`);
    return createClient(socket, pid, report);
  } catch (error) {
    socket.terminate();
    throw error;
  }
}

async function openClientOfLastingKeeper(place: KeeperPlace): Promise<TerminalKeeperClient> {
  for (let attempt = 1; attempt < CONNECT_ATTEMPTS; attempt += 1) {
    try {
      return await openClient(await ensureTerminalKeeper(place));
    } catch (error) {
      console.warn(`[terminal-keeper] waiting for a keeper that may be stopping: ${errorMessage(error)}`);
      await hasHelperStoppedWithin(path.join(place.stateDir, TERMINAL_KEEPER_LOCK_FILE_NAME), KEEPER_STOP_TIMEOUT_MS);
    }
  }
  return openClient(await ensureTerminalKeeper(place));
}

async function connectTerminalKeeper(place: KeeperPlace): Promise<TerminalKeeperClient | null> {
  try {
    return await openClientOfLastingKeeper(place);
  } catch (error) {
    console.warn(`[terminal-keeper] unavailable, so agents end with this server: ${errorMessage(error)}`);
    return null;
  }
}

export { connectTerminalKeeper, isTerminalKeeperRunning };
export type { TerminalKeeperClient };
