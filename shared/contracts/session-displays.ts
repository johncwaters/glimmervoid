import { z } from 'zod';

export const DISPLAY_LIMITS = Object.freeze({
  displaysPerSession: 12,
  blocks: 8,
  stats: 6,
  columns: 8,
  rows: 50,
  bars: 20,
  labelChars: 80,
  cellChars: 200,
  changeChars: 40,
});

const JSON_BYTES_PER_CHARACTER = 6;
export const DISPLAY_REQUEST_MAX_BYTES = DISPLAY_LIMITS.blocks * DISPLAY_LIMITS.rows * DISPLAY_LIMITS.columns * DISPLAY_LIMITS.cellChars * JSON_BYTES_PER_CHARACTER;

const DisplayId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, { error: 'id must be 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit' });
const DisplayLabel = z.string().min(1).max(DISPLAY_LIMITS.labelChars);
const DisplayCell = z.union([z.string().max(DISPLAY_LIMITS.cellChars), z.number().finite()]);
const DisplayTone = z.enum(['good', 'warn', 'bad', 'neutral']);

const StatsBlock = z.strictObject({
  kind: z.literal('stats'),
  stats: z.array(z.strictObject({
    label: DisplayLabel,
    value: DisplayCell.describe('The number or short text shown large'),
    change: z.string().min(1).max(DISPLAY_LIMITS.changeChars).optional().describe('A short delta under the value, such as +12% wow'),
    tone: DisplayTone.optional().describe('Colors the change: good, warn, bad or neutral'),
  })).min(1).max(DISPLAY_LIMITS.stats),
});

const TableBlock = z.strictObject({
  kind: z.literal('table'),
  columns: z.array(DisplayLabel).min(1).max(DISPLAY_LIMITS.columns),
  rows: z.array(z.array(DisplayCell).max(DISPLAY_LIMITS.columns)).max(DISPLAY_LIMITS.rows).describe('Each row lists one cell per column; numbers align right'),
}).refine((table) => table.rows.every((row) => row.length <= table.columns.length), { error: 'a table row has more cells than the table has columns' });

const BarsBlock = z.strictObject({
  kind: z.literal('bars'),
  bars: z.array(z.strictObject({ label: DisplayLabel, value: z.number().finite().min(0) })).min(1).max(DISPLAY_LIMITS.bars),
});

export const DisplayBlock = z.discriminatedUnion('kind', [StatsBlock, TableBlock, BarsBlock]);
export type DisplayBlock = z.infer<typeof DisplayBlock>;

const DisplayBlocks = z.array(DisplayBlock).min(1).max(DISPLAY_LIMITS.blocks);

export const AgentDisplayRequest = z.discriminatedUnion('command', [
  z.strictObject({ command: z.literal('show'), id: DisplayId, title: DisplayLabel, blocks: DisplayBlocks }),
  z.strictObject({ command: z.literal('clear'), id: DisplayId.optional() }),
]);
export type AgentDisplayRequest = z.infer<typeof AgentDisplayRequest>;

export const AgentDisplayReply = z.strictObject({ ok: z.literal(true), note: z.string() });
export type AgentDisplayReply = z.infer<typeof AgentDisplayReply>;

export const SessionDisplay = z.strictObject({ id: DisplayId, title: DisplayLabel, blocks: DisplayBlocks, postedAt: z.number().finite() });
export type SessionDisplay = z.infer<typeof SessionDisplay>;

export const SessionDisplaysBySession = z.record(z.string(), z.array(SessionDisplay));

export const DISPLAY_FIELD_SCHEMAS = Object.freeze({ id: DisplayId, title: DisplayLabel, blocks: DisplayBlocks });
