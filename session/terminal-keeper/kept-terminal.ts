import type { KeptTerminal, TerminalExit } from '../../shared/contracts/terminal-keeper.ts';

const UNREAD_LIMIT_BYTES = 1024 * 1024;
const LAST_OUTPUT_RESERVE_BYTES = 256 * 1024;
const LAST_OUTPUT_LIMIT_BYTES = UNREAD_LIMIT_BYTES + LAST_OUTPUT_RESERVE_BYTES / 2;

interface KeptProcess {
  readonly pid: number;
  onData(listener: (output: unknown) => void): unknown;
  onExit(listener: (exit: { exitCode: number; signal?: number }) => void): unknown;
  write(input: Buffer): void;
  resize(columns: number, rows: number): void;
  kill(): void;
  pause(): void;
  resume(): void;
  on?(event: 'newListener', listener: (eventName: string | symbol) => void): unknown;
}

interface KeptTerminalOptions {
  terminalId: string;
  terminalNumber: number;
  process: KeptProcess;
  onOutput: (offset: number, bytes: Buffer) => void;
  onExit: (exit: TerminalExit) => void;
}

function createByteRing(capacityBytes: number) {
  const storage = Buffer.alloc(capacityBytes);
  let endOffset = 0;

  function firstOffset(): number {
    return Math.max(0, endOffset - capacityBytes);
  }

  function push(bytes: Buffer): void {
    const skippedBytes = Math.max(0, bytes.length - capacityBytes);
    const newestBytes = bytes.subarray(skippedBytes);
    const bytesBeforeWrap = newestBytes.copy(storage, (endOffset + skippedBytes) % capacityBytes);
    newestBytes.copy(storage, 0, bytesBeforeWrap);
    endOffset += bytes.length;
  }

  function copyAll(): { offset: number; bytes: Buffer } {
    const offset = firstOffset();
    const start = offset % capacityBytes;
    const length = endOffset - offset;
    return { offset, bytes: Buffer.concat([storage.subarray(start, start + length), storage.subarray(0, Math.max(0, start + length - capacityBytes))]) };
  }

  return { push, copyAll, firstOffset, endOffset: () => endOffset };
}

type ByteRing = ReturnType<typeof createByteRing>;

function pauseWhileUnread(keptProcess: KeptProcess, output: ByteRing) {
  let readUpToOffset = 0;
  let isPaused = false;
  let isProcessEnding = false;

  function continueReading(): void {
    if (!isPaused) return;
    isPaused = false;
    keptProcess.resume();
  }

  function pauseWhenFull(): void {
    const unreadLimitBytes = isProcessEnding ? LAST_OUTPUT_LIMIT_BYTES : UNREAD_LIMIT_BYTES;
    if (isPaused || output.endOffset() - readUpToOffset < unreadLimitBytes) return;
    isPaused = true;
    keptProcess.pause();
  }

  function readUpTo(offset: number): void {
    readUpToOffset = Math.min(Math.max(readUpToOffset, offset), output.endOffset());
    if (readUpToOffset === output.endOffset()) continueReading();
  }

  function readLastOutputBeforeTheTerminalCloses(): void {
    keptProcess.on?.('newListener', (eventName) => {
      if (eventName !== 'close') return;
      isProcessEnding = true;
      continueReading();
    });
  }

  readLastOutputBeforeTheTerminalCloses();
  return { pauseWhenFull, readUpTo, readUpToOffset: () => readUpToOffset };
}

function killWithItsGroup(keptProcess: KeptProcess): void {
  if (process.platform === 'win32') {
    keptProcess.kill();
    return;
  }
  try {
    process.kill(-keptProcess.pid, 'SIGKILL');
  } catch (error) {
    const isAlreadyGone = error instanceof Error && 'code' in error && error.code === 'ESRCH';
    if (!isAlreadyGone) throw error;
  }
}

function createKeptTerminal({ terminalId, terminalNumber, process: keptProcess, onOutput, onExit }: KeptTerminalOptions) {
  const output = createByteRing(UNREAD_LIMIT_BYTES + LAST_OUTPUT_RESERVE_BYTES);
  const reading = pauseWhileUnread(keptProcess, output);
  let handover = '';
  let exit: TerminalExit | null = null;
  const ended = new Promise<void>((resolve) => { keptProcess.onExit(() => resolve()); });

  keptProcess.onData((received) => {
    const bytes = Buffer.isBuffer(received) ? received : Buffer.from(String(received));
    const offset = output.endOffset();
    output.push(bytes);
    onOutput(offset, bytes);
    reading.pauseWhenFull();
  });
  keptProcess.onExit(({ exitCode, signal }) => {
    exit = { exitCode, signal: signal ?? null };
    onExit(exit);
  });

  function describe(): KeptTerminal {
    return {
      terminalId, terminalNumber, pid: keptProcess.pid, handover, exit,
      firstOffset: output.firstOffset(), readUpToOffset: reading.readUpToOffset(), endOffset: output.endOffset(),
    };
  }

  return {
    terminalId,
    terminalNumber,
    describe,
    keptOutput: output.copyAll,
    readUpTo: reading.readUpTo,
    hasExited: () => exit !== null,
    record: (newHandover: string) => {
      handover = newHandover;
    },
    write: (input: Buffer) => {
      if (exit === null) keptProcess.write(input);
    },
    resize: (columns: number, rows: number) => {
      if (exit === null) keptProcess.resize(columns, rows);
    },
    end: async () => {
      if (exit !== null) return;
      killWithItsGroup(keptProcess);
      await ended;
    },
  };
}

type KeptTerminalHandle = ReturnType<typeof createKeptTerminal>;

export { createKeptTerminal };
export type { KeptProcess, KeptTerminalHandle };
