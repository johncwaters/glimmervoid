import { z } from 'zod';
import { piSessionIdFromPath } from '../../core/pi-paths-core.ts';
import { parseJsonLine, vendorUsageEntry } from './usage-entry-core.ts';
import type { UsageEntry } from './usage-entry-core.ts';

const PI_USAGE_MARKER = '"usage":{';
const PI_SESSION_HEADER_MARKER = '"type":"session"';

const TokenCount = z.number().nonnegative().catch(0);
const PiUsage = z.object({
  input: TokenCount,
  output: TokenCount,
  cacheRead: TokenCount,
  cacheWrite: TokenCount,
  cost: z.object({ total: z.number().nonnegative(), totalFromProvider: z.boolean().optional() }).nullable().catch(null),
});
const UsedModel = { provider: z.string().optional(), model: z.string().optional() };
const PiUsageRow = z.object({ id: z.string().min(1), timestamp: z.string(), ...UsedModel, usage: PiUsage });
const PiMessageRow = z.object({ id: z.string().min(1), timestamp: z.string(), message: z.object({ ...UsedModel, usage: PiUsage }) });

const PiSessionHeader = z.object({ type: z.literal('session'), cwd: z.string() });

function parsePiSessionCwd(line: string): string | null {
  return PiSessionHeader.safeParse(parseJsonLine(line, PI_SESSION_HEADER_MARKER)).data?.cwd ?? null;
}

function billedCostOf({ cost }: z.infer<typeof PiUsage>): number | null {
  return cost?.totalFromProvider === true ? cost.total : null;
}

function parsePiUsageLine(line: string, filePath: string): UsageEntry | null {
  const row = parseJsonLine(line, PI_USAGE_MARKER);
  if (!row) return null;
  const messageRow = PiMessageRow.safeParse(row);
  const usageRow = messageRow.success ? { ...messageRow.data, ...messageRow.data.message } : PiUsageRow.safeParse(row).data;
  if (!usageRow) return null;
  const { id, timestamp, provider, model, usage } = usageRow;
  const timestampMs = Date.parse(timestamp);
  const costUSD = billedCostOf(usage);
  const hasSpend = usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0 || costUSD !== null;
  if (!Number.isFinite(timestampMs) || !hasSpend) return null;
  return vendorUsageEntry({
    timestampMs,
    sessionId: piSessionIdFromPath(filePath),
    model: model && provider === 'openrouter' ? `openrouter/${model}` : model ?? null,
    input: usage.input,
    output: usage.output,
    cacheCreate: usage.cacheWrite,
    cacheRead: usage.cacheRead,
    costUSD,
    vendor: 'pi',
    messageId: `${id}:${timestampMs}`,
  });
}

export { PI_SESSION_HEADER_MARKER, PI_USAGE_MARKER, parsePiSessionCwd, parsePiUsageLine };
