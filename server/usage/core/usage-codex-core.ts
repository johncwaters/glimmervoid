import path from 'node:path';
import { parseJsonLine, summableNumberOr, timestampMsOf, vendorUsageEntry } from './usage-entry-core.ts';
import type { DedupIdentityEntry, UsageEntry } from './usage-entry-core.ts';
import { isRecord, numberOr, rawTextOr } from '../../../shared/coerce.ts';
import { rateLimitWindow } from './usage-statusline-core.ts';
import type { PlanLimitBucket, RateLimitWindow, RateLimitWindows } from './usage-statusline-core.ts';

interface CodexTokenUsage {
  input_tokens?: unknown;
  cached_input_tokens?: unknown;
  cache_write_input_tokens?: unknown;
  output_tokens?: unknown;
  reasoning_output_tokens?: unknown;
  total_tokens?: unknown;
}

export interface CodexUsageState {
  model: string | null;
  totalTokenUsage: CodexTokenUsage | null;
}

interface CodexLine {
  type?: unknown;
  timestamp?: unknown;
  payload?: {
    type?: unknown;
    model?: unknown;
    thread_settings?: unknown;
    info?: unknown;
  } | null;
}

const CODEX_USAGE_MARKERS = ['"token_count"', '"turn_context"', '"thread_settings_applied"'];

function carriesCodexUsageMarker(line: unknown): line is string {
  return typeof line === 'string' && CODEX_USAGE_MARKERS.some((marker) => line.includes(marker));
}

function createCodexUsageState(): CodexUsageState {
  return { model: null, totalTokenUsage: null };
}

function parseCodexUsageLine(
  line: unknown,
  state: CodexUsageState = createCodexUsageState(),
  { sessionId = null }: { sessionId?: string | null } = {},
): UsageEntry | null {
  if (!carriesCodexUsageMarker(line)) return null;
  const raw = parseJsonLine(line);
  if (!raw) return null;
  const parsed = raw as CodexLine;
  if (parsed.type === 'turn_context') return recordTurnContext(parsed, state);
  if (parsed.payload?.type === 'thread_settings_applied') return recordThreadSettings(parsed, state);
  if (parsed.payload?.type !== 'token_count') return null;

  const timestampMs = timestampMsOf(parsed.timestamp);
  if (!Number.isFinite(timestampMs)) return null;

  const rawInfo = parsed.payload?.info;
  if (!rawInfo || typeof rawInfo !== 'object') return null;
  const info = rawInfo as { total_token_usage?: unknown; last_token_usage?: unknown };
  const totalUsage = usageObjectOrNull(info.total_token_usage);
  if (isSameUsage(totalUsage, state.totalTokenUsage)) return null;
  const tokenUsage = usageObjectOrNull(info.last_token_usage) || deltaFromTotal(totalUsage, state.totalTokenUsage);
  if (!tokenUsage) return null;
  state.totalTokenUsage = totalUsage;

  const inputTokens = summableNumberOr(tokenUsage.input_tokens, 0);
  const cacheRead = summableNumberOr(tokenUsage.cached_input_tokens, 0);
  return vendorUsageEntry({
    timestampMs,
    sessionId: rawTextOr(sessionId, null),
    model: state.model,
    input: Math.max(0, inputTokens - cacheRead),
    output: summableNumberOr(tokenUsage.output_tokens, 0),
    cacheCreate: summableNumberOr(tokenUsage.cache_write_input_tokens, 0),
    cacheRead,
    costUSD: null,
    vendor: 'codex',
  });
}

const RATE_LIMITS_MARKER = '"rate_limits"';
const CODEX_PLAN_LIMIT_ID = 'codex';
const FIVE_HOUR_WINDOW_MINUTES = 300;
const SEVEN_DAY_WINDOW_MINUTES = 10080;

interface CodexRateLimitSnapshot {
  rateLimits: RateLimitWindows;
  ts: number;
  limitId?: string;
  limitName?: string | null;
}

function codexPlanWindows(rawWindows: readonly unknown[]): RateLimitWindows {
  const windowsByMinutes = new Map<number, RateLimitWindow | null>();
  for (const rawWindow of rawWindows) {
    if (!isRecord(rawWindow)) continue;
    windowsByMinutes.set(numberOr(rawWindow.window_minutes, 0), rateLimitWindow(rawWindow.used_percent, rawWindow.resets_at));
  }
  return {
    fiveHour: windowsByMinutes.get(FIVE_HOUR_WINDOW_MINUTES) ?? null,
    sevenDay: windowsByMinutes.get(SEVEN_DAY_WINDOW_MINUTES) ?? null,
  };
}

function parseCodexRateLimitsLine(line: unknown): CodexRateLimitSnapshot | null {
  if (typeof line !== 'string' || !line.includes(RATE_LIMITS_MARKER)) return null;
  const raw = parseJsonLine(line);
  if (!raw) return null;
  const parsed = raw as CodexLine & { payload?: { rate_limits?: unknown } | null };
  if (parsed.payload?.type !== 'token_count') return null;
  const rateLimits = parsed.payload.rate_limits;
  if (!isRecord(rateLimits)) return null;
  const ts = timestampMsOf(parsed.timestamp);
  if (!Number.isFinite(ts)) return null;
  const windows = codexPlanWindows([rateLimits.primary, rateLimits.secondary]);
  if (!windows.fiveHour && !windows.sevenDay) return null;
  const limitId = rawTextOr(rateLimits.limit_id, CODEX_PLAN_LIMIT_ID) ?? CODEX_PLAN_LIMIT_ID;
  const limitName = rawTextOr(rateLimits.limit_name, null);
  return { rateLimits: windows, ts, limitId, limitName };
}

function codexBucketLabel(limitId: string, limitName: string | null | undefined): string {
  if (limitName) return limitName;
  if (limitId === CODEX_PLAN_LIMIT_ID) return 'Codex';
  return limitId;
}

function compareCodexBucketIds(leftId: string, rightId: string): number {
  if (leftId === CODEX_PLAN_LIMIT_ID) return -1;
  if (rightId === CODEX_PLAN_LIMIT_ID) return 1;
  return leftId.localeCompare(rightId);
}

function mergeCodexRateLimitBuckets(
  bucketsById: ReadonlyMap<string, CodexRateLimitSnapshot>,
): CodexRateLimitSnapshot | null {
  if (bucketsById.size === 0) return null;
  const orderedEntries = [...bucketsById.entries()].sort(([leftId], [rightId]) => compareCodexBucketIds(leftId, rightId));
  let latestTs = 0;
  const buckets: PlanLimitBucket[] = [];
  for (const [id, snapshot] of orderedEntries) {
    if (snapshot.ts > latestTs) latestTs = snapshot.ts;
    buckets.push({
      id,
      label: codexBucketLabel(id, snapshot.limitName),
      fiveHour: snapshot.rateLimits.fiveHour,
      sevenDay: snapshot.rateLimits.sevenDay,
    });
  }
  const primary = buckets[0];
  const isSingleDefaultBucket = buckets.length === 1 && primary.id === CODEX_PLAN_LIMIT_ID && !orderedEntries[0][1].limitName;
  const rateLimits: RateLimitWindows = isSingleDefaultBucket
    ? { fiveHour: primary.fiveHour, sevenDay: primary.sevenDay }
    : { fiveHour: primary.fiveHour, sevenDay: primary.sevenDay, buckets };
  return { rateLimits, ts: latestTs };
}

function codexBucketsOf({ fiveHour, sevenDay, buckets }: RateLimitWindows, ts: number): Map<string, CodexRateLimitSnapshot> {
  if (!buckets) return new Map([[CODEX_PLAN_LIMIT_ID, { rateLimits: { fiveHour, sevenDay }, ts, limitId: CODEX_PLAN_LIMIT_ID }]]);
  return new Map(buckets.map((bucket) => [bucket.id, { rateLimits: { fiveHour: bucket.fiveHour, sevenDay: bucket.sevenDay }, ts, limitId: bucket.id, limitName: bucket.label }]));
}

function codexSessionIdFromPath(filePath: string): string | null {
  const base = path.basename(filePath, '.jsonl');
  const match = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.exec(base);
  if (match) return match[1];
  return base || null;
}

function codexDedupIdentity(entry: DedupIdentityEntry | null | undefined): string | null {
  if (!entry) return null;
  return [
    entry.vendor,
    entry.sessionId,
    entry.timestampMs,
    entry.model,
    entry.input,
    entry.output,
    entry.cacheCreate,
    entry.cacheRead,
  ].join(':');
}

function recordTurnContext(parsed: CodexLine, state: CodexUsageState): null {
  state.model = rawTextOr(parsed.payload?.model, null);
  return null;
}

function recordThreadSettings(parsed: CodexLine, state: CodexUsageState): null {
  const threadSettings = parsed.payload?.thread_settings as CodexTokenUsage & { model?: unknown } | undefined;
  if (!threadSettings || typeof threadSettings !== 'object') return null;
  state.model = rawTextOr(threadSettings.model, null) || state.model;
  return null;
}

function usageObjectOrNull(value: unknown): CodexTokenUsage | null {
  if (!value || typeof value !== 'object') return null;
  return value as CodexTokenUsage;
}

function isSameUsage(left: CodexTokenUsage | null, right: CodexTokenUsage | null): boolean {
  if (!left || !right) return false;
  return numberOr(left.input_tokens, 0) === numberOr(right.input_tokens, 0)
    && numberOr(left.cached_input_tokens, 0) === numberOr(right.cached_input_tokens, 0)
    && numberOr(left.cache_write_input_tokens, 0) === numberOr(right.cache_write_input_tokens, 0)
    && numberOr(left.output_tokens, 0) === numberOr(right.output_tokens, 0)
    && numberOr(left.reasoning_output_tokens, 0) === numberOr(right.reasoning_output_tokens, 0)
    && numberOr(left.total_tokens, 0) === numberOr(right.total_tokens, 0);
}

function deltaFromTotal(totalUsage: CodexTokenUsage | null, previousTotalUsage: CodexTokenUsage | null): CodexTokenUsage | null {
  if (!totalUsage) return null;
  if (!previousTotalUsage) return totalUsage;
  return {
    input_tokens: numberOr(totalUsage.input_tokens, 0) - numberOr(previousTotalUsage.input_tokens, 0),
    cached_input_tokens: numberOr(totalUsage.cached_input_tokens, 0) - numberOr(previousTotalUsage.cached_input_tokens, 0),
    cache_write_input_tokens: numberOr(totalUsage.cache_write_input_tokens, 0) - numberOr(previousTotalUsage.cache_write_input_tokens, 0),
    output_tokens: numberOr(totalUsage.output_tokens, 0) - numberOr(previousTotalUsage.output_tokens, 0),
    reasoning_output_tokens: numberOr(totalUsage.reasoning_output_tokens, 0) - numberOr(previousTotalUsage.reasoning_output_tokens, 0),
    total_tokens: numberOr(totalUsage.total_tokens, 0) - numberOr(previousTotalUsage.total_tokens, 0),
  };
}

export { CODEX_PLAN_LIMIT_ID, CODEX_USAGE_MARKERS, codexBucketsOf, codexDedupIdentity, codexSessionIdFromPath, createCodexUsageState, mergeCodexRateLimitBuckets, parseCodexRateLimitsLine, parseCodexUsageLine };
export type { CodexRateLimitSnapshot };
