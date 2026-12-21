import { z } from 'zod';

export const AgentAccountLimitWindow = z.object({
  name: z.enum(['5-hour', 'weekly']),
  pool: z.string().nullable(),
  usedPercent: z.number().nullable(),
  resetsAt: z.string().nullable(),
}).strict();
export type AgentAccountLimitWindow = z.infer<typeof AgentAccountLimitWindow>;

export const AgentAccountRow = z.object({
  agent: z.string(),
  account: z.string(),
  isCurrent: z.boolean(),
  status: z.enum(['open', 'unknown', 'limited', 'signed-out']),
  limitedUntil: z.string().nullable(),
  windows: z.array(AgentAccountLimitWindow),
  readAt: z.string().nullable(),
}).strict();
export type AgentAccountRow = z.infer<typeof AgentAccountRow>;

export const AgentAccountsReply = z.object({ ok: z.literal(true), accounts: z.array(AgentAccountRow), note: z.string() }).strict();
