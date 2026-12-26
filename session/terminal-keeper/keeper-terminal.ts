import { StringDecoder } from 'node:string_decoder';
import { encodeTerminalBytes } from '../../shared/contracts/terminal-keeper.ts';
import type { TerminalKeeperRequest } from '../../shared/contracts/terminal-keeper.ts';

type ProcessExit = { exitCode: number; signal?: number };
type OutputListener = (output: string, isReadBefore: boolean) => void;

interface KeeperTerminal {
  readonly pid: number;
  onData(listener: OutputListener): void;
  onExit(listener: (exit: ProcessExit) => void): void;
  write(input: string): void;
  resize(columns: number, rows: number): void;
  record(handover: string): void;
}

interface KeeperTerminalOptions {
  pid: number;
  terminalId: string;
  terminalNumber: number;
  readUpToOffset: number;
  request: (message: TerminalKeeperRequest) => void;
  sendBytes: (message: Buffer) => void;
}

function createKeeperTerminal({ pid, terminalId, terminalNumber, readUpToOffset, request, sendBytes }: KeeperTerminalOptions) {
  const decoder = new StringDecoder('utf8');
  const outputListeners = new Set<OutputListener>();
  const exitListeners = new Set<(exit: ProcessExit) => void>();
  let outputBeforeListener: { offset: number; bytes: Buffer }[] = [];
  let exit: ProcessExit | null = null;
  let isExitDelivered = false;

  function tellListeners(bytes: Buffer, isReadBefore: boolean): void {
    const text = decoder.write(bytes);
    if (text !== '') for (const listener of outputListeners) listener(text, isReadBefore);
  }

  function deliverOutput(offset: number, bytes: Buffer): void {
    const readBeforeLength = Math.min(Math.max(0, readUpToOffset - offset), bytes.length);
    tellListeners(bytes.subarray(0, readBeforeLength), true);
    tellListeners(bytes.subarray(readBeforeLength), false);
    sendBytes(encodeTerminalBytes({ kind: 'read-up-to', terminalNumber, offset: offset + bytes.length }));
  }

  function receiveOutput(offset: number, bytes: Buffer): void {
    if (outputListeners.size === 0) {
      outputBeforeListener.push({ offset, bytes });
      return;
    }
    deliverOutput(offset, bytes);
  }

  function receiveExit(received: ProcessExit): void {
    if (exit !== null) return;
    exit = received;
    if (outputListeners.size > 0) deliverExit(received);
  }

  function deliverExit(received: ProcessExit): void {
    if (isExitDelivered) return;
    isExitDelivered = true;
    for (const listener of exitListeners) listener(received);
    request({ type: 'forget', terminalId });
  }

  const terminal: KeeperTerminal = {
    pid,
    onData(listener) {
      outputListeners.add(listener);
      const waitingOutput = outputBeforeListener;
      outputBeforeListener = [];
      for (const { offset, bytes } of waitingOutput) deliverOutput(offset, bytes);
      const exitBeforeListener = exit;
      if (exitBeforeListener !== null) queueMicrotask(() => deliverExit(exitBeforeListener));
    },
    onExit(listener) {
      exitListeners.add(listener);
      if (exit !== null && isExitDelivered) listener(exit);
    },
    write: (input) => sendBytes(encodeTerminalBytes({ kind: 'input', terminalNumber, offset: 0, bytes: Buffer.from(input) })),
    resize: (cols, rows) => request({ type: 'resize', terminalId, cols, rows }),
    record: (handover) => request({ type: 'record', terminalId, handover }),
  };
  return { terminal, receiveOutput, receiveExit };
}

export { createKeeperTerminal };
export type { KeeperTerminal, ProcessExit };
