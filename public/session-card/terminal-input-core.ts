interface QueuedTerminalInput {
  seq: number;
  bytes: string;
  sentOnSocketId: number | null;
}

export interface TerminalInputQueueState {
  clientId: string;
  nextSeq: number;
  entries: QueuedTerminalInput[];
}

export function createTerminalInputQueue(clientId: string): TerminalInputQueueState {
  return { clientId, nextSeq: 1, entries: [] };
}

export function enqueueTerminalInput(
  state: TerminalInputQueueState,
  inputBytes: string,
  maxEntries: number,
): { accepted: boolean; entry: QueuedTerminalInput | null } {
  if (inputBytes === '' || state.entries.length >= maxEntries) return { accepted: false, entry: null };
  const entry: QueuedTerminalInput = { seq: state.nextSeq, bytes: inputBytes, sentOnSocketId: null };
  state.nextSeq += 1;
  state.entries.push(entry);
  return { accepted: true, entry };
}

export function takeUnsentEntries(state: TerminalInputQueueState, socketId: number): QueuedTerminalInput[] {
  const unsent: QueuedTerminalInput[] = [];
  for (const entry of state.entries) {
    if (entry.sentOnSocketId === socketId) continue;
    entry.sentOnSocketId = socketId;
    unsent.push(entry);
  }
  return unsent;
}

export function acknowledgeTerminalInput(state: TerminalInputQueueState, ackSeq: number): number {
  const previousCount = state.entries.length;
  state.entries = state.entries.filter((entry) => entry.seq > ackSeq);
  return previousCount - state.entries.length;
}

export function resetInFlightEntries(state: TerminalInputQueueState): void {
  for (const entry of state.entries) entry.sentOnSocketId = null;
}

export function clearTerminalInputQueue(state: TerminalInputQueueState): void {
  state.entries.length = 0;
}

function popLastWord(chars: string[]): void {
  while (chars.length > 0 && chars[chars.length - 1] === ' ') chars.pop();
  while (chars.length > 0 && chars[chars.length - 1] !== ' ' && chars[chars.length - 1] !== '\n') chars.pop();
}

export function renderHeldInputPreview(entries: readonly Pick<QueuedTerminalInput, 'bytes'>[]): string {
  const chars: string[] = [];
  for (const entry of entries) {
    const raw = entry.bytes;
    let index = 0;
    while (index < raw.length) {
      const char = raw[index];
      if (char === '\x1b') {
        const next = raw[index + 1];
        if (next === '\x7f' || next === '\b') {
          popLastWord(chars);
          index += 2;
          continue;
        }
        if (next === '\r' || next === '\n') {
          chars.push('\n');
          index += 2;
          continue;
        }
        if (next === '[') {
          index += 2;
          while (index < raw.length && !(raw.charCodeAt(index) >= 0x40 && raw.charCodeAt(index) <= 0x7e)) index += 1;
          index += 1;
          continue;
        }
        index += next === undefined ? 1 : 2;
        continue;
      }
      if (char === '\x7f' || char === '\b') {
        chars.pop();
        index += 1;
        continue;
      }
      if (char === '\r') {
        chars.push('\n');
        index += raw[index + 1] === '\n' ? 2 : 1;
        continue;
      }
      if (char === '\n' || char === '\t' || char.charCodeAt(0) >= 0x20) {
        chars.push(char);
      }
      index += 1;
    }
  }
  return chars.join('');
}
