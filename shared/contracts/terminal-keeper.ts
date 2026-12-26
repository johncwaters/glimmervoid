import { z } from 'zod';

export const TERMINAL_KEEPER_PROTOCOL_VERSION = 1;
export const TERMINAL_KEEPER_LOCK_FILE_NAME = 'keeper.lock';
export const TERMINAL_KEEPER_ADDRESS_FILE_NAME = 'keeper.json';
export const HOME_OWNER_KEEPER_FOLDER_NAME = 'home-owner';

const Port = z.number().int().min(1).max(65535);

export const TerminalKeeperOfAnyProtocol = z.object({
  protocolVersion: z.number().int().positive(),
  pid: z.number().int().positive(),
});

export const TerminalKeeperAddress = TerminalKeeperOfAnyProtocol.extend({
  port: Port,
  key: z.string().min(32),
});
export type TerminalKeeperAddress = z.infer<typeof TerminalKeeperAddress>;

const TerminalId = z.string().min(1).max(100);
const TerminalNumber = z.number().int().min(0).max(0xffffffff);
const Offset = z.number().int().nonnegative();
const Columns = z.number().int().positive();
const Rows = z.number().int().positive();

export const TerminalExit = z.strictObject({ exitCode: z.number().int(), signal: z.number().int().nullable() });
export type TerminalExit = z.infer<typeof TerminalExit>;

export const KeptTerminal = z.strictObject({
  terminalId: TerminalId,
  terminalNumber: TerminalNumber,
  pid: z.number().int(),
  handover: z.string(),
  firstOffset: Offset,
  readUpToOffset: Offset,
  endOffset: Offset,
  exit: TerminalExit.nullable(),
});
export type KeptTerminal = z.infer<typeof KeptTerminal>;

export function terminalKeeperAuthorization(key: string): string {
  return `Bearer ${key}`;
}

export const TerminalKeeperRequest = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('spawn'),
    terminalId: TerminalId,
    file: z.string().min(1),
    args: z.array(z.string()),
    env: z.record(z.string(), z.string()),
    cwd: z.string().min(1),
    terminalName: z.string().min(1),
    cols: Columns,
    rows: Rows,
  }),
  z.strictObject({ type: z.literal('attach'), terminalId: TerminalId }),
  z.strictObject({ type: z.literal('resize'), terminalId: TerminalId, cols: Columns, rows: Rows }),
  z.strictObject({ type: z.literal('record'), terminalId: TerminalId, handover: z.string() }),
  z.strictObject({ type: z.literal('forget'), terminalId: TerminalId }),
  z.strictObject({ type: z.literal('end'), terminalId: TerminalId }),
  z.strictObject({ type: z.literal('end-all') }),
  z.strictObject({ type: z.literal('end-with-server') }),
  z.strictObject({ type: z.literal('serve-agents'), port: Port }),
  z.strictObject({ type: z.literal('hold-agents') }),
]);
export type TerminalKeeperRequest = z.infer<typeof TerminalKeeperRequest>;

export const TerminalKeeperReport = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('terminals'), doorPort: Port, terminals: z.array(KeptTerminal) }),
  z.strictObject({ type: z.literal('spawned'), terminalId: TerminalId, terminalNumber: TerminalNumber, pid: z.number().int() }),
  z.strictObject({ type: z.literal('spawn-failed'), terminalId: TerminalId, reason: z.string() }),
  z.strictObject({ type: z.literal('exited'), terminalId: TerminalId, exit: TerminalExit }),
  z.strictObject({ type: z.literal('agents-held') }),
]);
export type TerminalKeeperReport = z.infer<typeof TerminalKeeperReport>;

const TERMINAL_BYTES_KINDS = ['output', 'input', 'read-up-to'] as const;
type TerminalBytesKind = typeof TERMINAL_BYTES_KINDS[number];
interface TerminalBytes {
  kind: TerminalBytesKind;
  terminalNumber: number;
  offset: number;
  bytes: Buffer;
}

const KIND_BYTES = 1;
const TERMINAL_NUMBER_BYTES = 4;
const OFFSET_BYTES = 6;
const HEADER_BYTES = KIND_BYTES + TERMINAL_NUMBER_BYTES + OFFSET_BYTES;
const NO_BYTES = Buffer.alloc(0);

export function encodeTerminalBytes({ kind, terminalNumber, offset, bytes = NO_BYTES }: Omit<TerminalBytes, 'bytes'> & { bytes?: Buffer }): Buffer {
  const message = Buffer.allocUnsafe(HEADER_BYTES + bytes.length);
  message.writeUInt8(TERMINAL_BYTES_KINDS.indexOf(kind), 0);
  message.writeUInt32BE(terminalNumber, KIND_BYTES);
  message.writeUIntBE(offset, KIND_BYTES + TERMINAL_NUMBER_BYTES, OFFSET_BYTES);
  bytes.copy(message, HEADER_BYTES);
  return message;
}

export function decodeTerminalBytes(message: Buffer): TerminalBytes | null {
  if (message.length < HEADER_BYTES) return null;
  const kind = TERMINAL_BYTES_KINDS.at(message.readUInt8(0));
  if (kind === undefined) return null;
  return {
    kind,
    terminalNumber: message.readUInt32BE(KIND_BYTES),
    offset: message.readUIntBE(KIND_BYTES + TERMINAL_NUMBER_BYTES, OFFSET_BYTES),
    bytes: message.subarray(HEADER_BYTES),
  };
}
