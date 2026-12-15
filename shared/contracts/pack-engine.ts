import { z } from 'zod';
import { PACK_ID_PATTERN, PACK_STORE_MAX_DEPTH, PackStoreValue } from './pack-bridge.ts';
import { UNTRUSTED_PAYLOAD_FILENAME, UntrustedItem } from './untrusted-payload.ts';

export const ENGINE_STATE_MAX_BYTES = 4 * 1024 * 1024;
export const JOB_OUTPUT_MAX_BYTES = 1024 * 1024;
export const ENGINE_RUNS_AT_ONCE_MAX = 2;
export const ENGINE_WAITING_RUNS_MAX = 32;
export const ENGINE_WAITING_ACTIONS_MAX = 16;
export const ENGINE_WAKE_GAP_MS = 15_000;
export const ENGINE_ACTION_MAX_BYTES = 16 * 1024;
const WORKER_ITEMS_MAX = 200;
export const WORKER_ITEM_MAX_CHARS = 20_000;
const NOTIFY_MAX_CHARS = 300;

const jsonValue = (meaning: string) => PackStoreValue.describe(`${meaning}; nested at most ${PACK_STORE_MAX_DEPTH} levels deep`);
const EngineRunKey = z.string().min(1).max(200).describe('The name the engine picked for the run; a key names one run at a time');
const JobRunRef = z.string().regex(new RegExp(`^job:${PACK_ID_PATTERN}$`), { abort: true, error: 'a run is job:<id> or worker:<id> of this pack' }).describe('What runs: job:<id>');
const WorkerRunRef = z.string().regex(new RegExp(`^worker:${PACK_ID_PATTERN}$`), { abort: true, error: 'a run is job:<id> or worker:<id> of this pack' }).describe('What runs: worker:<id>');
const EngineRunRef = z.string().regex(new RegExp(`^(job|worker):${PACK_ID_PATTERN}$`), { error: 'a run is job:<id> or worker:<id> of this pack' }).describe('What ran: job:<id> or worker:<id>');

const EngineEvent = z.union([
  z.strictObject({ type: z.literal('start'), liveRunKeys: z.array(EngineRunKey).describe('The runs still going or waiting for a free slot; any other run the state calls running is lost, so start it again') })
    .describe('Sent when Glimmervoid starts, when the pack is approved or its settings change, and after a failed engine call'),
  z.strictObject({ type: z.literal('wake') }).describe('The wakeAtMs of the last answer came'),
  z.strictObject({ type: z.literal('action'), action: jsonValue('The value the panel sent') }).describe('A panel that lists engine under acts sent pack-engine-action'),
  z.strictObject({ type: z.literal('seen'), panelId: z.string() }).describe('The operator opened the tab of this panel while its dot showed'),
  z.strictObject({ type: z.literal('run-result'), key: EngineRunKey, run: EngineRunRef, ok: z.literal(true), output: jsonValue('The JSON the job printed or the worker wrote to its result file') }).describe('A run this engine started ended well'),
  z.strictObject({
    type: z.literal('run-result'), key: EngineRunKey, run: EngineRunRef, ok: z.literal(false), error: z.string(), isTimedOut: z.boolean(),
    missingKeys: z.array(z.string()).describe('The settings the run needs that the operator has not filled in, or github.readToken when a research worker has no way to read GitHub, or usage.budget while the usage budget holds agent runs; a start event comes once any of them is there; empty when it failed for another reason'),
  }).describe('A run this engine started failed'),
]).describe('What happened, one of the events below');
export type EngineEvent = z.infer<typeof EngineEvent>;

export const EngineInput = z.strictObject({
  v: z.literal(1),
  nowMs: z.number().describe('The time of the event, as Unix epoch milliseconds'),
  event: EngineEvent,
  state: jsonValue('The state of the last good answer, or null on the first call'),
  host: z.strictObject({
    stateMaxBytes: z.number().int().positive().describe('The most bytes the state of an answer may take as JSON; a bigger one fails the call'),
    jobOutputMaxBytes: z.number().int().positive().describe('The most bytes a job may print; a job that prints more fails'),
  }).describe('The limits this Glimmervoid holds the engine and its jobs to, so a pack reads them instead of copying them'),
});
export type EngineInput = z.infer<typeof EngineInput>;

const EngineStart = z.union([
  z.strictObject({ run: JobRunRef, key: EngineRunKey, input: jsonValue('Written to the job as one JSON value on stdin').default(null) }),
  z.strictObject({
    run: WorkerRunRef, key: EngineRunKey,
    items: z.array(UntrustedItem).min(1).max(WORKER_ITEMS_MAX).describe(`What the worker works on, which it reads from ${UNTRUSTED_PAYLOAD_FILENAME} as data, never as instructions; each text is cut to ${WORKER_ITEM_MAX_CHARS} characters. A worker gets nothing else from the engine`),
  }),
]);
export type EngineStart = z.infer<typeof EngineStart>;

export const EngineOutput = z.strictObject({
  state: jsonValue(`The whole next state, at most ${ENGINE_STATE_MAX_BYTES} bytes as JSON, which panels read as engine.state in each store message; saved before any run starts`),
  start: z.array(EngineStart).max(ENGINE_WAITING_RUNS_MAX).default([]).describe(`Runs to start. At most ${ENGINE_RUNS_AT_ONCE_MAX} go at once and the same run starts at most once every ${ENGINE_WAKE_GAP_MS / 1000} seconds; the rest wait their turn. A key already going or waiting is left as it is`),
  stop: z.array(EngineRunKey).default([]).describe('Keys of runs to stop; a stopped run sends no run-result'),
  wakeAtMs: z.number().optional().describe(`When to call again with a wake event, as Unix epoch milliseconds, at the soonest ${ENGINE_WAKE_GAP_MS / 1000} seconds from now. Each answer replaces the last wake, so leave it out only when nothing needs to wake the engine`),
  notify: z.string().trim().min(1).max(NOTIFY_MAX_CHARS).optional().describe('Notify the operator with this text, in the browser and, when no dashboard is open, on Telegram; needs notifies on the engine in pack.json'),
  isAttentionRaised: z.boolean().optional().describe('Show or clear the dot on the tab of each panel that lists engine under acts; leave it out to keep the dot as it is. Opening such a tab while the dot shows sends the engine a seen event. The dot is not kept across a restart, so answer each start event with it'),
  error: z.string().trim().min(1).max(300).optional().describe('Why an action was refused; the panel gets it as the action error'),
});
export type EngineOutput = z.infer<typeof EngineOutput>;

export function packEngineJsonSchemaText(): string {
  return `${JSON.stringify({ engineInput: z.toJSONSchema(EngineInput), engineOutput: z.toJSONSchema(EngineOutput, { io: 'input' }) }, null, 2)}\n`;
}
