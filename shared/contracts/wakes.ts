import { z } from 'zod';
import { EVENTS_PER_SESSION_MAX, LauncherEvent, SEEN_EVENT_IDS_MAX } from './pack-events.ts';

export const MAX_WAKE_TEXT_CHARS = 2000;
export const MAX_WAKE_WHEN_CHARS = 200;
const MAX_WAKE_INPUT_BYTES = 4096;
const MAX_WAKE_INPUT_DEPTH = 32;
const WAKE_KINDS = ['in', 'at', 'cron', 'source'] as const;
const WAKE_STATUSES = ['pending', 'fired', 'missed', 'failed', 'cancelled'] as const;
const WAKE_ORIGINS = ['agent', 'parent', 'limit-reset'] as const;

const PACK_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const WakeId = z.string({ error: 'the wake must be a string' }).regex(/^w[1-9][0-9]{0,8}$/, { error: 'a wake id looks like w3; glimmervoid wake list shows them' });
export const WakeKind = z.enum(WAKE_KINDS);
export const WakeSourceRef = z.string({ error: 'source must be a string' }).regex(/^[a-z0-9][a-z0-9-]{0,39}\/[a-z0-9][a-z0-9-]{0,39}$/, { error: 'a wake source looks like <pack>/<job>; glimmervoid wake sources lists them' });
const WakeChildTarget = z.string({ error: 'child must be a string' }).trim().min(1, { error: 'child must not be empty' }).max(300, { error: 'child must be at most 300 characters' }).optional();

function isShallowJson(root: unknown): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) continue;
    if (frame.depth > MAX_WAKE_INPUT_DEPTH) return false;
    const { value, depth } = frame;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') continue;
    if (typeof value === 'number') { if (!Number.isFinite(value)) return false; continue; }
    if (typeof value !== 'object') return false;
    const children = Array.isArray(value) ? value : Object.values(value);
    for (const child of children) stack.push({ value: child, depth: depth + 1 });
  }
  return true;
}

const UTF8_ENCODER = new TextEncoder();

function isWithinWakeInputBytes(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && UTF8_ENCODER.encode(serialized).byteLength <= MAX_WAKE_INPUT_BYTES;
  } catch {
    return false;
  }
}

const WakeInput = z.unknown()
  .refine((value) => value === undefined || isShallowJson(value), { error: `wake input must be plain JSON nested at most ${MAX_WAKE_INPUT_DEPTH} levels deep` })
  .refine((value) => value === undefined || isWithinWakeInputBytes(value), { error: `wake input must be at most ${MAX_WAKE_INPUT_BYTES} bytes of JSON` })
  .optional();

export const WakeSourceEvent = LauncherEvent;
export type WakeSourceEvent = z.infer<typeof WakeSourceEvent>;

export const WakeSourceInfo = z.strictObject({
  source: WakeSourceRef,
  pack: z.string().min(1).max(40),
  jobId: z.string().min(1).max(40),
  label: z.string().min(1).max(40),
  description: z.string().min(1).max(300),
  inputHint: z.string().max(300).nullable(),
  intervalSeconds: z.number().int().min(30).max(86400),
});
export type WakeSourceInfo = z.infer<typeof WakeSourceInfo>;

const CONTROL_CHARACTER_PATTERN = /(?:[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}|\p{Default_Ignorable_Code_Point})/u;

const WakeText = z.string({ error: 'text must be a string' })
  .trim()
  .min(1, { error: 'a wake needs text, the prompt typed into this session when it fires' })
  .max(MAX_WAKE_TEXT_CHARS, { error: `wake text must be at most ${MAX_WAKE_TEXT_CHARS} characters` })
  .refine((text) => !CONTROL_CHARACTER_PATTERN.test(text), { error: 'wake text must be one line with no control characters, because it is typed into the terminal' });

const WakeWhen = z.string({ error: 'when must be a string' })
  .trim()
  .min(1, { error: 'a wake needs a when' })
  .max(MAX_WAKE_WHEN_CHARS, { error: `when must be at most ${MAX_WAKE_WHEN_CHARS} characters` })
  .refine((when) => !CONTROL_CHARACTER_PATTERN.test(when), { error: 'when must be one line with no control characters, because a cron pattern is typed into the terminal' });

export const WakeSchedule = z.union([
  z.strictObject({ kind: z.enum(['in', 'at']), fireAt: z.number().finite() }),
  z.strictObject({ kind: z.literal('cron'), pattern: z.string().min(1).max(MAX_WAKE_WHEN_CHARS).refine((pattern) => !CONTROL_CHARACTER_PATTERN.test(pattern)), timezone: z.string().min(1).max(100) }),
  z.strictObject({
    kind: z.literal('source'),
    pack: z.string().regex(PACK_SEGMENT_PATTERN),
    job: z.string().regex(PACK_SEGMENT_PATTERN),
    input: WakeInput,
    once: z.boolean().default(false),
    intervalSeconds: z.number().int().min(30).max(86400),
    seeded: z.boolean().default(false),
    seenEventIds: z.array(z.string().min(1).max(200)).max(SEEN_EVENT_IDS_MAX).default([]),
    pendingEvents: z.array(WakeSourceEvent).max(EVENTS_PER_SESSION_MAX).default([]),
    lastDeliveredEvents: z.array(WakeSourceEvent).max(EVENTS_PER_SESSION_MAX).default([]),
  }),
]);
export type SourceWakeSchedule = Extract<z.infer<typeof WakeSchedule>, { kind: 'source' }>;

export const DeliveredWakeEntry = z.strictObject({
  sessionId: z.string().min(1).max(300),
  wakeId: WakeId,
  source: WakeSourceRef,
  events: z.array(WakeSourceEvent).max(EVENTS_PER_SESSION_MAX),
});
export type DeliveredWakeEntry = z.infer<typeof DeliveredWakeEntry>;

const WakeOrigin = z.enum(WAKE_ORIGINS);
const StoredWakeText = z.string().min(1).max(MAX_WAKE_TEXT_CHARS);

const AgentSetWake = z.strictObject({
  id: WakeId,
  sessionId: z.string().min(1).max(300),
  schedule: WakeSchedule,
  text: StoredWakeText,
  setAt: z.number().finite(),
  nextFireAt: z.number().finite(),
  status: z.enum(WAKE_STATUSES),
});

export const Wake = AgentSetWake.extend({ origin: WakeOrigin, setByName: z.string().min(1).max(200).optional() });

export const WakeStoreFile = z.strictObject({
  version: z.literal(3),
  lastWakeNumber: z.number().int().nonnegative(),
  wakes: z.array(Wake),
  recentDelivered: z.array(DeliveredWakeEntry).optional(),
});

const V2Wake = AgentSetWake.extend({ origin: z.enum(['agent', 'limit-reset']) });

const V2WakeStoreFile = z.strictObject({
  version: z.literal(2),
  lastWakeNumber: z.number().int().nonnegative(),
  wakes: z.array(V2Wake),
});

const AgentOnlyWakeStoreFile = z.strictObject({
  version: z.literal(1),
  lastWakeNumber: z.number().int().nonnegative(),
  wakes: z.array(AgentSetWake),
});

const StoredWakeFile = z.union([
  WakeStoreFile,
  V2WakeStoreFile.transform((file): WakeStoreFile => ({ version: 3, lastWakeNumber: file.lastWakeNumber, wakes: file.wakes })),
  AgentOnlyWakeStoreFile.transform((file): WakeStoreFile => ({ version: 3, lastWakeNumber: file.lastWakeNumber, wakes: file.wakes.map((wake) => ({ ...wake, origin: 'agent' })) })),
]);

function wakeNumericId(wakeId: string): number {
  const parsed = Number.parseInt(wakeId.slice(1), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function highestWakeNumberOf(wakes: readonly Wake[], recentDelivered: readonly DeliveredWakeEntry[] = []): number {
  let highest = 0;
  for (const wake of wakes) highest = Math.max(highest, wakeNumericId(wake.id));
  for (const entry of recentDelivered) highest = Math.max(highest, wakeNumericId(entry.wakeId));
  return highest;
}

function salvageWakeForVersion(entry: unknown, version: 1 | 2 | 3): Wake | null {
  if (version === 3) return Wake.safeParse(entry).data ?? null;
  if (version === 2) return V2Wake.safeParse(entry).data ?? null;
  const parsed = AgentSetWake.safeParse(entry);
  return parsed.success ? { ...parsed.data, origin: 'agent' } : null;
}

function salvagedWakeNumberOf(raw: Record<string, unknown>, wakes: readonly Wake[], delivered: readonly DeliveredWakeEntry[]): number {
  const stored = typeof raw.lastWakeNumber === 'number' && Number.isInteger(raw.lastWakeNumber) && raw.lastWakeNumber >= 0 ? raw.lastWakeNumber : 0;
  return Math.max(stored, highestWakeNumberOf(wakes, delivered));
}

function salvagedDeliveredOf(raw: Record<string, unknown>, version: 1 | 2 | 3): DeliveredWakeEntry[] {
  if (version !== 3 || !Array.isArray(raw.recentDelivered)) return [];
  return raw.recentDelivered.flatMap((entry) => {
    const parsed = DeliveredWakeEntry.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export function parseStoredWakeFile(raw: unknown): WakeStoreFile | null {
  const full = StoredWakeFile.safeParse(raw);
  if (full.success) {
    return { ...full.data, lastWakeNumber: Math.max(full.data.lastWakeNumber, highestWakeNumberOf(full.data.wakes, full.data.recentDelivered)) };
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const version = record.version;
  if (version !== 1 && version !== 2 && version !== 3) return null;
  const rawWakes = Array.isArray(record.wakes) ? record.wakes : [];
  const salvagedWakes = rawWakes.flatMap((entry) => {
    const wake = salvageWakeForVersion(entry, version);
    return wake ? [wake] : [];
  });
  const salvagedDelivered = salvagedDeliveredOf(record, version);
  if (salvagedWakes.length === 0 && salvagedDelivered.length === 0) return null;
  const lastWakeNumber = salvagedWakeNumberOf(record, salvagedWakes, salvagedDelivered);
  return { version: 3, lastWakeNumber, wakes: salvagedWakes, ...(salvagedDelivered.length > 0 ? { recentDelivered: salvagedDelivered } : {}) };
}

export const AgentWakeRequest = z.discriminatedUnion('sub', [
  z.strictObject({ sub: z.literal('in'), when: WakeWhen, text: WakeText, child: WakeChildTarget }),
  z.strictObject({ sub: z.literal('at'), when: WakeWhen, text: WakeText, child: WakeChildTarget }),
  z.strictObject({ sub: z.literal('cron'), when: WakeWhen, text: WakeText, child: WakeChildTarget }),
  z.strictObject({ sub: z.literal('on'), source: WakeSourceRef, input: WakeInput, text: WakeText, once: z.boolean().optional(), child: WakeChildTarget }),
  z.strictObject({ sub: z.literal('sources') }),
  z.strictObject({ sub: z.literal('read'), wake: WakeId, child: WakeChildTarget }),
  z.strictObject({ sub: z.literal('list'), child: WakeChildTarget }),
  z.strictObject({ sub: z.literal('cancel'), wake: WakeId, child: WakeChildTarget }),
], { error: 'wake takes in, at, cron, on, sources, read, list or cancel' });

export const WakeView = z.strictObject({
  id: WakeId,
  kind: WakeKind,
  pattern: z.string().nullable(),
  text: z.string(),
  nextFireAt: z.number().finite(),
  nextFire: z.string(),
});

export const AgentWakeReply = z.union([
  z.strictObject({ ok: z.literal(true), wake: WakeView, timezone: z.string(), note: z.string() }),
  z.strictObject({ ok: z.literal(true), wakes: z.array(WakeView), timezone: z.string() }),
  z.strictObject({ ok: z.literal(true), sources: z.array(WakeSourceInfo) }),
  z.strictObject({ ok: z.literal(true), wake: WakeId, source: z.string(), events: z.array(WakeSourceEvent), text: z.string() }),
  z.strictObject({ ok: z.literal(true), cancelled: WakeId }),
]);

export type Wake = z.infer<typeof Wake>;
export type WakeKind = z.infer<typeof WakeKind>;
export type WakeOrigin = z.infer<typeof WakeOrigin>;
export type WakeSchedule = z.infer<typeof WakeSchedule>;
export type WakeStoreFile = z.infer<typeof WakeStoreFile>;
export type WakeView = z.infer<typeof WakeView>;
export type AgentWakeRequest = z.infer<typeof AgentWakeRequest>;
export type AgentWakeReply = z.infer<typeof AgentWakeReply>;
