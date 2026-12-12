import { z } from 'zod';
import { ENGINE_STORE_KEY, PACK_ID_PATTERN, PACK_STORE_MAX_DEPTH, PackStoreValue } from './pack-bridge.ts';

export const ENGINE_STATE_MAX_BYTES = 4 * 1024 * 1024;
export const ENGINE_RUNS_AT_ONCE_MAX = 2;
export const ENGINE_WAITING_RUNS_MAX = 32;
export const ENGINE_WAITING_ACTIONS_MAX = 16;
export const ENGINE_WAKE_GAP_MS = 15_000;
export const ENGINE_ACTION_MAX_BYTES = 16 * 1024;

const jsonValue = (meaning: string) => PackStoreValue.describe(`${meaning}; nested at most ${PACK_STORE_MAX_DEPTH} levels deep`);
const EngineRunKey = z.string().min(1).max(200).describe('The name the engine picked for the run; a key names one run at a time');
const EngineRunRef = z.string().regex(new RegExp(`^job:${PACK_ID_PATTERN}$`), { error: 'a run is job:<id>, a job of this pack' }).describe('What runs: job:<id>');

const EngineEvent = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('start'), liveRunKeys: z.array(EngineRunKey).describe('The runs still going or waiting for a free slot; any other run the state calls running is lost, so start it again') })
    .describe('Sent when Glimmervoid starts, when the pack is approved or its settings change, and after a failed engine call'),
  z.strictObject({ type: z.literal('wake') }).describe('The wakeAtMs of the last answer came'),
  z.strictObject({ type: z.literal('action'), action: jsonValue('The value the panel sent') }).describe('A panel that lists engine under acts sent pack-engine-action'),
  z.strictObject({ type: z.literal('run-result'), key: EngineRunKey, run: EngineRunRef, ok: z.literal(true), output: jsonValue('The JSON the run printed') }).describe('A run this engine started ended well'),
  z.strictObject({
    type: z.literal('run-result'), key: EngineRunKey, run: EngineRunRef, ok: z.literal(false), error: z.string(), isTimedOut: z.boolean(),
    missingKeys: z.array(z.string()).describe('The settings the run needs that the operator has not filled in; empty when it failed for another reason'),
  }).describe('A run this engine started failed'),
]).describe('What happened, one of the events below');
export type EngineEvent = z.infer<typeof EngineEvent>;

export const EngineInput = z.strictObject({
  v: z.literal(1),
  nowMs: z.number().describe('The time of the event, as Unix epoch milliseconds'),
  event: EngineEvent,
  state: jsonValue('The state of the last good answer, or null on the first call'),
});
export type EngineInput = z.infer<typeof EngineInput>;

const EngineStart = z.strictObject({ run: EngineRunRef, key: EngineRunKey, input: jsonValue('Written to the run as one JSON value on stdin').default(null) });
export type EngineStart = z.infer<typeof EngineStart>;

export const EngineOutput = z.strictObject({
  state: jsonValue(`The whole next state, at most ${ENGINE_STATE_MAX_BYTES} bytes as JSON, which panels read in the pack store under the key ${ENGINE_STORE_KEY}; saved before any run starts`),
  start: z.array(EngineStart).max(ENGINE_WAITING_RUNS_MAX).default([]).describe(`Runs to start. At most ${ENGINE_RUNS_AT_ONCE_MAX} go at once and the same run starts at most once every ${ENGINE_WAKE_GAP_MS / 1000} seconds; the rest wait their turn. A key already going or waiting is left as it is`),
  stop: z.array(EngineRunKey).default([]).describe('Keys of runs to stop; a stopped run sends no run-result'),
  wakeAtMs: z.number().optional().describe(`When to call again with a wake event, as Unix epoch milliseconds, at the soonest ${ENGINE_WAKE_GAP_MS / 1000} seconds from now. Each answer replaces the last wake, so leave it out only when nothing needs to wake the engine`),
  error: z.string().trim().min(1).max(300).optional().describe('Why an action was refused; the panel gets it as the action error'),
});
export type EngineOutput = z.infer<typeof EngineOutput>;

export function packEngineJsonSchemaText(): string {
  return `${JSON.stringify({ engineInput: z.toJSONSchema(EngineInput), engineOutput: z.toJSONSchema(EngineOutput, { io: 'input' }) }, null, 2)}\n`;
}
