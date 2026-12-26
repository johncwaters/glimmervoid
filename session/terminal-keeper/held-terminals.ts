import pty from 'node-pty';
import { assertLaunchable } from '../../server/child-process-safe.ts';
import { requireExecutableSpawnHelper } from '../../server/node-pty-preflight.ts';
import { decodeTerminalBytes, encodeTerminalBytes } from '../../shared/contracts/terminal-keeper.ts';
import type { TerminalKeeperReport, TerminalKeeperRequest } from '../../shared/contracts/terminal-keeper.ts';
import { errorMessage } from '../../shared/text.ts';
import { createKeptTerminal } from './kept-terminal.ts';
import type { KeptProcess, KeptTerminalHandle } from './kept-terminal.ts';

type SpawnRequest = Extract<TerminalKeeperRequest, { type: 'spawn' }>;

const PID_NOT_YET_KNOWN = 0;

interface ServerLink {
  report(message: TerminalKeeperReport): void;
  sendBytes(message: Buffer): void;
}

function spawnProcess({ file, args, env, cwd, terminalName, cols, rows }: SpawnRequest): KeptProcess {
  requireExecutableSpawnHelper();
  assertLaunchable(file);
  return pty.spawn(file, args, { name: terminalName, cols, rows, cwd, env, encoding: null });
}

function createTerminalRegistry() {
  const terminalsById = new Map<string, KeptTerminalHandle>();
  const terminalsByNumber = new Map<number, KeptTerminalHandle>();

  return {
    withId: (terminalId: string) => terminalsById.get(terminalId),
    withNumber: (terminalNumber: number) => terminalsByNumber.get(terminalNumber),
    all: () => [...terminalsById.values()],
    add: (terminal: KeptTerminalHandle) => {
      terminalsById.set(terminal.terminalId, terminal);
      terminalsByNumber.set(terminal.terminalNumber, terminal);
    },
    remove: (terminal: KeptTerminalHandle) => {
      terminalsById.delete(terminal.terminalId);
      terminalsByNumber.delete(terminal.terminalNumber);
    },
  };
}

type TerminalRegistry = ReturnType<typeof createTerminalRegistry>;

function createAttachedTerminals(registry: TerminalRegistry, { report, sendBytes }: ServerLink) {
  const attachedNumbers = new Set<number>();
  let nextTerminalNumber = 0;

  function sendOutput(terminalNumber: number, offset: number, bytes: Buffer): void {
    if (attachedNumbers.has(terminalNumber)) sendBytes(encodeTerminalBytes({ kind: 'output', terminalNumber, offset, bytes }));
  }

  function start(request: SpawnRequest): void {
    const { terminalId } = request;
    if (registry.withId(terminalId) !== undefined) throw new Error('the keeper already holds a terminal with this id');
    const terminalNumber = nextTerminalNumber;
    let isAnnounced = false;
    const announceOncePidIsKnown = (): void => {
      if (isAnnounced || terminal.describe().pid === PID_NOT_YET_KNOWN) return;
      isAnnounced = true;
      report({ type: 'spawned', terminalId, terminalNumber, pid: terminal.describe().pid });
    };
    const terminal = createKeptTerminal({
      terminalId,
      terminalNumber,
      process: spawnProcess(request),
      onOutput: (offset, bytes) => {
        announceOncePidIsKnown();
        sendOutput(terminalNumber, offset, bytes);
      },
      onExit: (exit) => {
        announceOncePidIsKnown();
        if (!isAnnounced) report({ type: 'spawn-failed', terminalId, reason: 'the program ended before it started' });
        if (!isAnnounced) registry.remove(terminal);
        if (isAnnounced && attachedNumbers.has(terminalNumber)) report({ type: 'exited', terminalId, exit });
      },
    });
    nextTerminalNumber += 1;
    registry.add(terminal);
    attachedNumbers.add(terminalNumber);
    announceOncePidIsKnown();
  }

  function attach(terminal: KeptTerminalHandle): void {
    const { offset, bytes } = terminal.keptOutput();
    attachedNumbers.add(terminal.terminalNumber);
    sendOutput(terminal.terminalNumber, offset, bytes);
    const { terminalId, exit } = terminal.describe();
    if (exit !== null) report({ type: 'exited', terminalId, exit });
  }

  function forget(terminal: KeptTerminalHandle): void {
    if (!terminal.hasExited()) return;
    registry.remove(terminal);
    attachedNumbers.delete(terminal.terminalNumber);
  }

  return { start, attach, forget, detachAll: () => attachedNumbers.clear() };
}

function createHeldTerminals(link: ServerLink) {
  const registry = createTerminalRegistry();
  const attached = createAttachedTerminals(registry, link);

  function spawnTerminal(request: SpawnRequest): void {
    const { terminalId } = request;
    try {
      attached.start(request);
    } catch (error) {
      link.report({ type: 'spawn-failed', terminalId, reason: errorMessage(error) });
    }
  }

  function handleRequest(request: Exclude<TerminalKeeperRequest, { type: 'end-all' | 'end-with-server' | 'serve-agents' | 'hold-agents' }>): void {
    if (request.type === 'spawn') {
      spawnTerminal(request);
      return;
    }
    const terminal = registry.withId(request.terminalId);
    if (terminal === undefined) return;
    if (request.type === 'attach') attached.attach(terminal);
    if (request.type === 'resize') terminal.resize(request.cols, request.rows);
    if (request.type === 'record') terminal.record(request.handover);
    if (request.type === 'forget') attached.forget(terminal);
    if (request.type === 'end') terminal.end().catch((error: unknown) => console.warn(`[terminal-keeper] could not end a program: ${errorMessage(error)}`));
  }

  function handleTerminalBytes(message: Buffer): void {
    const terminalBytes = decodeTerminalBytes(message);
    if (terminalBytes === null) return;
    const terminal = registry.withNumber(terminalBytes.terminalNumber);
    if (terminalBytes.kind === 'input') terminal?.write(terminalBytes.bytes);
    if (terminalBytes.kind === 'read-up-to') terminal?.readUpTo(terminalBytes.offset);
  }

  return {
    handleRequest,
    handleTerminalBytes,
    detachAll: attached.detachAll,
    describeAll: () => registry.all().map((terminal) => terminal.describe()),
    isEmpty: () => registry.all().length === 0,
    endAll: async () => {
      await Promise.all(registry.all().map((terminal) => terminal.end()));
    },
  };
}

export { createHeldTerminals };
