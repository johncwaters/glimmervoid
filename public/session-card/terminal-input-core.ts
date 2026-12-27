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

const DIM_ON = '\x1b[2m';
const DIM_OFF = '\x1b[22m';

export function localEchoSequenceFor(inputBytes: string): string {
  const parts: string[] = [];
  let pendingPrintable = '';
  const flushPrintable = () => {
    if (pendingPrintable === '') return;
    parts.push(`${DIM_ON}${pendingPrintable}${DIM_OFF}`);
    pendingPrintable = '';
  };
  let index = 0;
  while (index < inputBytes.length) {
    const char = inputBytes[index];
    if (char === '\x1b') {
      flushPrintable();
      const next = inputBytes[index + 1];
      if (next === '[') {
        index += 2;
        while (index < inputBytes.length && !(inputBytes.charCodeAt(index) >= 0x40 && inputBytes.charCodeAt(index) <= 0x7e)) index += 1;
        index += 1;
        continue;
      }
      if (next === 'O') {
        index += inputBytes[index + 2] === undefined ? 2 : 3;
        continue;
      }
      index += next === undefined ? 1 : 2;
      continue;
    }
    if (char === '\x7f' || char === '\b') {
      flushPrintable();
      parts.push('\b \b');
      index += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      flushPrintable();
      parts.push('\r\n');
      index += char === '\r' && inputBytes[index + 1] === '\n' ? 2 : 1;
      continue;
    }
    const code = char.charCodeAt(0);
    if ((code >= 0x20 && code < 0x7f) || code >= 0xa0) {
      pendingPrintable += char;
    }
    index += 1;
  }
  flushPrintable();
  return parts.join('');
}

export const MAX_TERMINAL_INPUT_CHUNK_CHARS = 16384;
export const BRACKETED_PASTE_START = '\x1b[200~';
export const BRACKETED_PASTE_END = '\x1b[201~';
export const LARGE_PASTE_THRESHOLD_CHARS = MAX_TERMINAL_INPUT_CHUNK_CHARS - BRACKETED_PASTE_START.length - BRACKETED_PASTE_END.length;
export const LARGE_PASTE_FILENAME = 'pasted.txt';
export const LARGE_PASTE_MIME_TYPE = 'text/plain';

export function isOversizedPasteText(text: string): boolean {
  return text.length > LARGE_PASTE_THRESHOLD_CHARS;
}

export function stripBracketedPaste(inputBytes: string): string {
  if (inputBytes.startsWith(BRACKETED_PASTE_START) && inputBytes.endsWith(BRACKETED_PASTE_END)) {
    return inputBytes.slice(BRACKETED_PASTE_START.length, inputBytes.length - BRACKETED_PASTE_END.length);
  }
  return inputBytes;
}

export function unwrapTerminalPaste(inputBytes: string): string {
  return stripBracketedPaste(inputBytes).replace(/\r\n|\r/g, '\n');
}

const SUBMIT_ONLY_BYTES_RE = /^[\r\n \t]+$/;

export function isSubmitOnlyQueuedInput(entries: readonly Pick<QueuedTerminalInput, 'bytes'>[]): boolean {
  return entries.length > 0 && entries.every((entry) => SUBMIT_ONLY_BYTES_RE.test(entry.bytes));
}

export function dropUnsentSubmitOnlyEntries(state: TerminalInputQueueState): boolean {
  const unsentEntries = state.entries.filter((entry) => entry.sentOnSocketId === null);
  if (!isSubmitOnlyQueuedInput(unsentEntries) && renderHeldInputPreview(unsentEntries).trim() !== '') return false;
  if (unsentEntries.length === 0) return false;
  state.entries = state.entries.filter((entry) => entry.sentOnSocketId !== null);
  return true;
}

function stripBareSubmitBytes(bytes: string): string {
  let output = '';
  let index = 0;
  while (index < bytes.length) {
    const char = bytes[index];
    if (char === '\x1b' && (bytes[index + 1] === '\r' || bytes[index + 1] === '\n')) {
      output += char + bytes[index + 1];
      index += 2;
      continue;
    }
    if (char !== '\r' && char !== '\n') output += char;
    index += 1;
  }
  return output;
}

export function stripTrailingSubmitFromUnsentEntries(state: TerminalInputQueueState): boolean {
  if (dropUnsentSubmitOnlyEntries(state)) return true;
  let didStrip = false;
  for (let index = state.entries.length - 1; index >= 0; index -= 1) {
    const entry = state.entries[index];
    if (entry.sentOnSocketId !== null) continue;
    const stripped = stripBareSubmitBytes(entry.bytes);
    if (stripped === entry.bytes) continue;
    didStrip = true;
    if (stripped === '') {
      state.entries.splice(index, 1);
      continue;
    }
    entry.bytes = stripped;
  }
  return didStrip;
}

export function formatLargePasteNotice(byteLength: number): string {
  const sizeLabel = byteLength >= 1024 * 1024
    ? `${(byteLength / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(byteLength / 1024))} KB`;
  return `Large paste (${sizeLabel}) saved to a file and inserted as a path.`;
}

export function prepareRestoredDraftInput(draftText: string): string {
  let end = draftText.length;
  while (end > 0 && (draftText[end - 1] === '\r' || draftText[end - 1] === '\n')) end -= 1;
  return draftText.slice(0, end).replace(/\r\n|\r|\n/g, ' ');
}
