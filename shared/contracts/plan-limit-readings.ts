import { z } from 'zod';
import { AgentAccountId } from './agent-accounts.ts';

const LimitPoint = z.tuple([z.number(), z.number()]);

export const PlanLimitWindow = z.object({
  pct: z.number().nullable(),
  resetsAtMs: z.number().nullable(),
  history: z.array(LimitPoint).optional(),
});
export type PlanLimitWindow = z.infer<typeof PlanLimitWindow>;

export const PlanLimitBucket = z.object({
  id: z.string(),
  label: z.string(),
  fiveHour: PlanLimitWindow.nullable(),
  sevenDay: PlanLimitWindow.nullable(),
});
export type PlanLimitBucket = z.infer<typeof PlanLimitBucket>;

export const PlanLimitsVendor = z.enum(['claude', 'codex', 'antigravity']);
export type PlanLimitsVendor = z.infer<typeof PlanLimitsVendor>;

const StoredPlanLimitReading = z.object({
  vendor: PlanLimitsVendor,
  accountId: AgentAccountId.nullable().optional(),
  snapshot: z.object({
    ts: z.number(),
    rateLimits: z.object({
      fiveHour: PlanLimitWindow.nullable(),
      sevenDay: PlanLimitWindow.nullable(),
      buckets: z.array(PlanLimitBucket).optional(),
    }),
  }),
});
export type StoredPlanLimitReading = z.infer<typeof StoredPlanLimitReading>;

export const PlanLimitReadingsFile = z.object({ version: z.literal(1), readings: z.array(StoredPlanLimitReading) });
export type PlanLimitReadingsFile = z.infer<typeof PlanLimitReadingsFile>;
