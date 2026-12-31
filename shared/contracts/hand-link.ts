import { z } from 'zod';

import { TRANSFER_CHUNK_BYTES } from './transfer-messages.ts';

const BUILD_MAX_CHARS = 64;
const AGENT_NAME_MAX_CHARS = 32;
const PRINTABLE_LINE = /^[^\p{Cc}\p{Cs}]*$/u;

function printableLine(maxChars: number) {
  return z.string().max(maxChars).regex(PRINTABLE_LINE);
}

export const HAND_LINK_MIN_PROTOCOL = 29;
export const MACHINE_HAND_ROUTE = '/machine-link/hand';
export const WIP_BUNDLE_MAX_BYTES = 8 * 1024 * 1024;
export const HAND_LINK_WIRE_PROFILE = Object.freeze({
  route: MACHINE_HAND_ROUTE,
  chunkBytes: TRANSFER_CHUNK_BYTES,
  maxChunkBase64Chars: Math.ceil(TRANSFER_CHUNK_BYTES / 3) * 4,
  maxChunksPerRpc: Math.ceil(WIP_BUNDLE_MAX_BYTES / TRANSFER_CHUNK_BYTES) + 1,
  maxInFlightRpcs: 32,
  maxLocalAgents: 32,
  replacedCloseCode: 4001,
});

const HandRpcId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const HandMachineName = printableLine(40).min(1);
export const HandRefusalCode = z.enum(['protocol-mismatch', 'name-collision', 'capacity-full', 'invalid-hello']);
export type HandRefusalCode = z.infer<typeof HandRefusalCode>;

export function createHandWireFrameSchema<
  InfoSchema extends z.ZodType,
  FeedFrameSchema extends z.ZodType,
  ChildFrameSchema extends z.ZodType,
  HomeIdSchema extends z.ZodType,
  MachineIdSchema extends z.ZodType,
>({ info, feedFrame, childFrame, homeId, machineId }: {
  info: InfoSchema;
  feedFrame: FeedFrameSchema;
  childFrame: ChildFrameSchema;
  homeId: HomeIdSchema;
  machineId: MachineIdSchema;
}) {
  return z.discriminatedUnion('type', [
    z.object({
      type: z.literal('hello'), name: HandMachineName, build: printableLine(BUILD_MAX_CHARS),
      protocol: z.number().int(), minProtocol: z.number().int().optional(), info,
      localAgents: z.array(printableLine(AGENT_NAME_MAX_CHARS)).max(HAND_LINK_WIRE_PROFILE.maxLocalAgents),
      localLoginAgents: z.array(printableLine(AGENT_NAME_MAX_CHARS)).max(HAND_LINK_WIRE_PROFILE.maxLocalAgents).optional(),
    }),
    z.object({
      type: z.literal('hello-ack'), homeId, machineId, deviceId: printableLine(64).min(1),
      protocol: z.number().int(), minProtocol: z.number().int().optional(),
    }),
    z.object({ type: z.literal('hello-refused'), status: z.number().int().min(400).max(599), reason: printableLine(400), reasonCode: HandRefusalCode }),
    z.object({ type: z.literal('replaced'), reason: printableLine(200) }),
    z.object({ type: z.literal('feed'), frame: feedFrame }),
    z.object({ type: z.literal('child-frame'), frame: childFrame }),
    z.object({
      type: z.literal('rpc-request'), id: HandRpcId, route: printableLine(256), body: z.unknown(),
      hasChunks: z.boolean().optional(), expectedBytes: z.number().int().min(1).max(WIP_BUNDLE_MAX_BYTES).optional(),
    }),
    z.object({ type: z.literal('rpc-chunk'), id: HandRpcId, seq: z.number().int().nonnegative(), dataBase64: z.string().max(HAND_LINK_WIRE_PROFILE.maxChunkBase64Chars), isLast: z.boolean() }),
    z.object({ type: z.literal('rpc-reply'), id: HandRpcId, status: z.number().int().min(100).max(599), body: z.unknown() }),
  ]);
}

export const MACHINE_CLI_VERSION = '3';
export const MACHINE_CLI_HANDS_MIN_VERSION = 3;
const CLI_VERSION_PATTERN = /^[1-9]\d*$/;

export function parseMachineCliVersion(version: unknown): number {
  const raw: unknown = Array.isArray(version) ? (version as readonly unknown[])[0] : version;
  return typeof raw === 'string' && CLI_VERSION_PATTERN.test(raw) ? Number(raw) : 1;
}
