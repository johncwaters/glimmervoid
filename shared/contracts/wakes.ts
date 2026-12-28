import { z } from 'zod';
import { EVENTS_PER_SESSION_MAX, LauncherEvent, SEEN_EVENT_IDS_MAX } from './pack-events.ts';

export const MAX_WAKE_TEXT_CHARS = 2000;
export const MAX_WAKE_WHEN_CHARS = 200;
const WAKE_KINDS = ['in', 'at', 'cron', 'source'] as const;
const WAKE_STATUSES = ['pending', 'fired', 'missed', 'failed', 'cancelled'] as const;
const WAKE_ORIGINS = ['agent', 'parent', 'limit-reset'] as const;

export const WakeId = z.string({ error: 'the wake must be a string' }).regex(/^w[1-9][0-9]{0,8}$/, { error: 'a wake id looks like w3; glimmervoid wake list shows them' });
export const WakeKind = z.enum(WAKE_KINDS);
export const WakeSourceRef = z.string({ error: 'source must be a string' }).regex(/^[a-z0-9][a-z0-9-]{0,39}\/[a-z0-9][a-z0-9-]{0,39}$/, { error: 'a wake source looks like <pack>/<job>; glimmervoid wake sources lists them' });
const WakeChildTarget = z.string({ error: 'child must be a string' }).trim().min(1, { error: 'child must not be empty' }).max(300, { error: 'child must be at most 300 characters' }).optional();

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

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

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
  z.strictObject({ kind: z.literal('cron'), pattern: z.string().min(1).max(MAX_WAKE_WHEN_CHARS), timezone: z.string().min(1).max(100) }),
  z.strictObject({
    kind: z.literal('source'),
    pack: z.string().min(1).max(40),
    job: z.string().min(1).max(40),
    input: z.unknown().optional(),
    once: z.boolean().default(false),
    intervalSeconds: z.number().int().min(30).max(86400),
    seeded: z.boolean().default(false),
    seenEventIds: z.array(z.string().min(1).max(200)).max(SEEN_EVENT_IDS_MAX).default([]),
    pendingEvents: z.array(WakeSourceEvent).max(EVENTS_PER_SESSION_MAX).default([]),
  }),
]);
export type SourceWakeSchedule = Extract<z.infer<typeof WakeSchedule>, { kind: 'source' }>;

const WakeOrigin = z.enum(WAKE_ORIGINS);

const AgentSetWake = z.strictObject({
  id: WakeId,
  sessionId: z.string().min(1).max(300),
  schedule: WakeSchedule,
  text: z.string().min(1).max(MAX_WAKE_TEXT_CHARS),
  setAt: z.number().finite(),
  nextFireAt: z.number().finite(),
  status: z.enum(WAKE_STATUSES),
});

export const Wake = AgentSetWake.extend({ origin: WakeOrigin, setByName: z.string().min(1).max(200).optional() });

export const WakeStoreFile = z.strictObject({
  version: z.literal(3),
  lastWakeNumber: z.number().int().nonnegative(),
  wakes: z.array(Wake),
});

const V2WakeStoreFile = z.strictObject({
  version: z.literal(2),
  lastWakeNumber: z.number().int().nonnegative(),
  wakes: z.array(AgentSetWake.extend({ origin: z.enum(['agent', 'limit-reset']) })),
});

const AgentOnlyWakeStoreFile = z.strictObject({
  version: z.literal(1),
  lastWakeNumber: z.number().int().nonnegative(),
  wakes: z.array(AgentSetWake),
});

export const StoredWakeFile = z.union([
  WakeStoreFile,
  V2WakeStoreFile.transform((file): WakeStoreFile => ({ version: 3, lastWakeNumber: file.lastWakeNumber, wakes: file.wakes })),
  AgentOnlyWakeStoreFile.transform((file): WakeStoreFile => ({ version: 3, lastWakeNumber: file.lastWakeNumber, wakes: file.wakes.map((wake) => ({ ...wake, origin: 'agent' })) })),
]);

export const AgentWakeRequest = z.discriminatedUnion('sub', [
  z.strictObject({ sub: z.literal('in'), when: WakeWhen, text: WakeText, child: WakeChildTarget }),
  z.strictObject({ sub: z.literal('at'), when: WakeWhen, text: WakeText, child: WakeChildTarget }),
  z.strictObject({ sub: z.literal('cron'), when: WakeWhen, text: WakeText, child: WakeChildTarget }),
  z.strictObject({ sub: z.literal('on'), source: WakeSourceRef, input: z.unknown().optional(), text: WakeText, once: z.boolean().optional(), child: WakeChildTarget }),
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
