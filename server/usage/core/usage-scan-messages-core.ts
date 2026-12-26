import { z } from 'zod';

import { PlanLimitBucket, PlanLimitWindow } from '../../../shared/contracts/plan-limit-readings.ts';
import { ModelBurnRate, UsageBudget, UsageCoverageRow, UsageReportRanges, UsageScanSummary } from '../../../shared/contracts/usage-report.ts';

type DistributiveOmit<Value, Key extends PropertyKey> = Value extends unknown ? Omit<Value, Key> : never;

const RequestEnvelope = { requestId: z.number().int(), timezone: z.string() };

const UsageScanRequest = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pass'), ...RequestEnvelope, scopeDirs: z.array(z.string()).nullable() }),
  z.strictObject({ kind: z.literal('session-stats'), ...RequestEnvelope, targets: z.array(z.strictObject({ vendor: z.string(), sessionId: z.string() })) }),
  z.strictObject({ kind: z.literal('report'), ...RequestEnvelope }),
]);
type UsageScanRequest = z.infer<typeof UsageScanRequest>;
type UsageScanRequestBody = DistributiveOmit<UsageScanRequest, 'requestId'>;

const UsageScanSettings = z.strictObject({
  priceByModel: z.map(z.string(), z.record(z.string(), z.unknown())),
  retainDays: z.number().int().positive(),
  extraProjectsDirs: z.array(z.string()),
  vendors: z.strictObject({ codex: z.boolean(), antigravity: z.boolean() }),
  warehousePath: z.string().nullable(),
  warehouseRetainDays: z.number().int().positive(),
  storeFolder: z.string(),
  budget: z.strictObject({ dailyUsd: z.number().nullable(), monthlyUsd: z.number().nullable(), pauseAtLimit: z.boolean() }),
  lanesPath: z.string().nullable(),
});
type UsageScanSettings = z.infer<typeof UsageScanSettings>;

const CodexRateLimits = z.strictObject({
  rateLimits: z.strictObject({ fiveHour: PlanLimitWindow.nullable(), sevenDay: PlanLimitWindow.nullable(), buckets: z.array(PlanLimitBucket).optional() }),
  ts: z.number(),
  limitId: z.string().optional(),
  limitName: z.string().nullable().optional(),
});
type CodexRateLimits = z.infer<typeof CodexRateLimits>;

const GenerationRollupRow = z.strictObject({
  sessionId: z.string(),
  model: z.string(),
  vendor: z.string(),
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheCreate: z.number(),
  costUSD: z.number(),
  hasKnownCost: z.boolean(),
  isModelKnown: z.boolean(),
});

const BudgetSpend = z.strictObject({ todayKey: z.string(), monthKey: z.string(), todayUsd: z.number(), monthUsd: z.number() });
type BudgetSpend = z.infer<typeof BudgetSpend>;

const UsageScanPass = z.strictObject({
  outcome: z.enum(['complete', 'byte-limited', 'io-failed']),
  files: z.number().int(),
  entries: z.number().int(),
  newEntries: z.number().int(),
  ioFailures: z.number().int(),
  durationMs: z.number(),
  codexRateLimits: CodexRateLimits.nullable(),
  codexAccountRateLimits: z.array(z.strictObject({ agentSessionId: z.string(), snapshot: CodexRateLimits })),
  generationRollup: z.array(GenerationRollupRow),
  budgetSpend: BudgetSpend.nullable(),
});
type UsageScanPass = z.infer<typeof UsageScanPass>;

const LiveSessionStats = z.strictObject({
  tokens: z.number(),
  costUSD: z.number(),
  input: z.number(),
  cacheRead: z.number(),
  vendor: z.string(),
  model: z.string().nullable(),
  lastTs: z.number().nullable(),
  lastHourCostUSD: z.number(),
});
type LiveSessionStats = z.infer<typeof LiveSessionStats>;

const UsageScanReport = z.strictObject({
  ts: z.number(),
  tz: z.string(),
  ranges: UsageReportRanges,
  coverage: z.array(UsageCoverageRow),
  budget: UsageBudget.nullable(),
  burnRates: z.record(z.string(), ModelBurnRate).optional(),
  missingModels: z.array(z.string()),
  scan: UsageScanSummary,
  resolutionError: z.string().nullable(),
});
type UsageScanReport = z.infer<typeof UsageScanReport>;

const UsageScanAnswer = z.strictObject({
  requestId: z.number().int(),
  ok: z.literal(true),
  pass: UsageScanPass.optional(),
  sessionStats: z.map(z.string(), LiveSessionStats).optional(),
  report: UsageScanReport.optional(),
});
type UsageScanAnswer = z.infer<typeof UsageScanAnswer>;

const UsageScanReply = z.discriminatedUnion('ok', [
  UsageScanAnswer,
  z.strictObject({ requestId: z.number().int(), ok: z.literal(false), error: z.string() }),
]);
type UsageScanReply = z.infer<typeof UsageScanReply>;

export { CodexRateLimits, UsageScanReply, UsageScanRequest, UsageScanSettings };
export type { BudgetSpend, LiveSessionStats, UsageScanAnswer, UsageScanPass, UsageScanReport, UsageScanRequestBody };
