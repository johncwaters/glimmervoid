import nodeFsPromises from 'node:fs/promises';
import path from 'node:path';

import { USAGE_RETAIN_DAYS_RANGE } from '../../shared/settings-ranges.ts';
import { budgetScopesAtLimit, pausedPeriodsAfter, pausedScopesInPeriod, readPausedPeriods, normalizeBudgetConfig } from './core/usage-budget-core.ts';
import type { BudgetConfig, BudgetPausedPeriods } from './core/usage-budget-core.ts';
import type { BudgetHoldPhase } from '../session/session-budget-pause.ts';
import { cacheHitPctOf } from './core/usage-aggregate-core.ts';
import { continuationDelayMs, shouldEvaluateDespiteIoFailures } from './core/usage-scan-core.ts';
import type { PassOutcome } from './core/usage-scan-core.ts';
import {
  normalizeAntigravityQuota,
  normalizeStatuslinePayload,
  selectOfficialSessionCost,
  sessionMeterInputsOf,
} from './core/usage-statusline-core.ts';
import type { PlanLimitsVendor, StatuslineSnapshot } from './core/usage-statusline-core.ts';
import { CODEX_PLAN_LIMIT_ID, codexBucketsOf, mergeCodexRateLimitBuckets } from './core/usage-codex-core.ts';
import type { CodexRateLimitSnapshot } from './core/usage-codex-core.ts';
import { createJsonStateStore } from '../json-file.ts';
import { createLaneLog } from '../lanes/lane-log.ts';
import { loadPricing } from './usage-pricing.ts';
import { costForEntry, lookupModelPrice } from './core/usage-pricing-core.ts';
import type { SessionMeterReading } from '../../shared/contracts/control/lane-messages.ts';
import type { UnsentServerMessageOf } from '../../shared/contracts/index.ts';
import type { PricingResult } from './usage-pricing.ts';
import type { Telemetry } from '../telemetry.ts';
import { createPlanLimitReadings } from './plan-limit-readings.ts';
import { createUsageScanClient } from './usage-scan-client.ts';
import type { UsageScanClient } from './usage-scan-client.ts';
import type { BudgetSpend, LiveSessionStats, UsageScanPass, UsageScanReport } from './core/usage-scan-messages-core.ts';
import { errorMessage } from '../../shared/text.ts';
import { isRecord } from '../../shared/coerce.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearIntervalFn, ClearTimeoutFn, SetIntervalFn, SetTimeoutFn } from '../../shared/timer-deps.ts';
import { createCoalescedTimer } from '../../shared/coalesce-timer.ts';
import { clock } from '../../shared/clock.ts';

const USAGE_SCAN_INTERVAL_MINUTES = 5;
const USAGE_WAREHOUSE_RETAIN_DAYS = 365;
const USAGE_COST_MODE = 'auto';
const USAGE_VENDORS = Object.freeze({ codex: true, antigravity: true });

const DEFAULT_USAGE_CONFIG = Object.freeze({
  enabled: true,
  retainDays: 90,
  extraProjectsDirs: [],
  budget: { dailyUsd: null, monthlyUsd: null, pauseAtLimit: false },
});

const OFFICIAL_COST_CAP = 200;
const SESSION_METER_CAP = 200;

const NUDGE_DEBOUNCE_MS = 2000;

const PARTIAL_CONTINUE_MS = 15000;
const IO_FAILURE_EVALUATION_LIMIT = 3;

const CODEX_AGENT_ID = 'codex';

const STATS_OF_UNREAD_SESSION: Omit<LiveSessionStats, 'vendor'> = Object.freeze({ tokens: 0, costUSD: 0, input: 0, cacheRead: 0, model: null, lastTs: null, lastHourCostUSD: 0 });

interface UsageLaneConfig {
  enabled: boolean;
  retainDays: number;
  extraProjectsDirs: string[];
  budget: BudgetConfig;
}

interface WiringConfig {
  usage?: unknown;
  agentAccounts?: readonly { id: string }[];
  telegram?: { botToken?: string; chatId?: string } | null;
}

interface WiringSession {
  name?: string;
  ephemeral?: boolean;
  resumeSessionId?: string | null;
  accountIdInUse?: string | null;
  accountInUseSinceMs?: number | null;
  agentId?: string;
  hasLivePty?: boolean;
}

type SessionsMessage = {
  type: string;
  ts: number;
  pricingSource: string | null;
  sessions: {
    id: string;
    name?: string;
    vendor?: string;
    model?: string | null;
    tokens: number;
    costUSD: number;
    lastHourCostUSD?: number;
    cacheHitPct?: number | null;
    lastTs: number | null;
    officialCostUSD: number | null | undefined;
  }[];
};

interface UsageWiringOptions {
  config: WiringConfig;
  sessions?: Map<string, WiringSession>;
  broadcast?: (message: Record<string, unknown>) => void;
  warehousePath?: string | null;
  snapshotPath?: string | null;
  appVersion?: string;
  lanesPath?: string | null;
  budgetStatePath?: string | null;
  planLimitsPath?: string | null;
  onBudgetHold?: (phase: BudgetHoldPhase) => string[];
  telemetry?: Pick<Telemetry, 'captureAiGenerations'> | null;
  fsPromises?: typeof nodeFsPromises;
  nowFn?: () => number;
  setIntervalFn?: SetIntervalFn;
  clearIntervalFn?: ClearIntervalFn;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  logger?: Pick<Console, 'warn' | 'log'>;
  debug?: boolean | (() => boolean);
}

function integerWithin(value: unknown, { min, max }: { min: number; max: number }, fallback: number): number {
  if (!Number.isInteger(value)) return fallback;
  const numeric = Number(value);
  if (numeric < min || numeric > max) return fallback;
  return numeric;
}

function absoluteDirList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim()) && path.isAbsolute(entry.trim()))
    .map((entry) => entry.trim());
}

function resolveUsageConfig(usage: unknown): UsageLaneConfig {
  const source: Record<string, unknown> = isRecord(usage) ? usage : {};
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_USAGE_CONFIG.enabled,
    retainDays: integerWithin(source.retainDays, USAGE_RETAIN_DAYS_RANGE, DEFAULT_USAGE_CONFIG.retainDays),
    extraProjectsDirs: absoluteDirList(source.extraProjectsDirs),
    budget: normalizeBudgetConfig(source.budget as { dailyUsd?: unknown; monthlyUsd?: unknown; pauseAtLimit?: unknown } | null),
  };
}

function usageShouldStart(cfg: { usage?: unknown } | null | undefined): boolean {
  return resolveUsageConfig(cfg?.usage).enabled;
}

function usageCfgKey(cfg: { usage?: unknown } | null | undefined): string {
  return JSON.stringify({ usage: cfg?.usage || null });
}

function formatBudgetUsd(value: unknown): string {
  const number = Number.isFinite(value) ? Number(value) : 0;
  return `$${number.toFixed(2)}`;
}

interface StoredSessionMeter {
  message: UnsentServerMessageOf<'session-meter'>;
  pricingModelId: string | null;
}

function meterReadingOf(message: UnsentServerMessageOf<'session-meter'>): SessionMeterReading {
  const { type: _type, id: _id, ts: _ts, ...reading } = message;
  return reading;
}

function createUsageWiring({
  config,
  sessions = new Map(),
  broadcast = () => {},

  warehousePath = null,
  snapshotPath = null,
  appVersion = '',
  lanesPath = null,

  budgetStatePath = null,
  planLimitsPath = null,
  onBudgetHold = () => [],

  telemetry = null,
  fsPromises = nodeFsPromises,
  nowFn = clock.nowMs,
  setIntervalFn = DEFAULT_TIMER_FNS.setIntervalFn,
  clearIntervalFn = DEFAULT_TIMER_FNS.clearIntervalFn,
  setTimeoutFn = DEFAULT_TIMER_FNS.setTimeoutFn,
  clearTimeoutFn = DEFAULT_TIMER_FNS.clearTimeoutFn,
  logger = console,
  debug = false,
}: UsageWiringOptions) {
  const laneLog = createLaneLog({ prefix: '[usage]', logger, debugFlag: debug });
  let cfg = resolveUsageConfig(config.usage);
  let budgetHold: { kind: 'unread' } | { kind: 'read'; holdReason: string | null } = { kind: 'unread' };
  let lastPassOutcome: PassOutcome | null = null;
  let budgetPausedPeriods: BudgetPausedPeriods = { daily: null, monthly: null };
  let lastKey = usageCfgKey(config);
  let scanClient: UsageScanClient | null = null;
  let sessionStatsByKey: ReadonlyMap<string, LiveSessionStats> = new Map();
  let latestBudgetSpend: BudgetSpend | null = null;
  let pricing: PricingResult | null = null;
  let startPromise: Promise<void> | null = null;
  let startRequested = false;
  let stopped = false;
  let passSettled: Promise<void> | null = null;
  let intervalTimer: NodeJS.Timeout | null = null;
  let continueTimer: NodeJS.Timeout | null = null;
  let scansClosing: Promise<unknown> = Promise.resolve();
  let lastSessionsSignature: string | null = null;
  let lastReportMessage: Record<string, unknown> | null = null;
  let ioFailureStreak = 0;
  let ioFailureStreakId = 0;

  const planLimitReadings = createPlanLimitReadings({
    filePath: planLimitsPath,
    fsPromises,
    nowFn,
    broadcast,
    isKnownAccount: (accountId) => (config.agentAccounts ?? []).some((account) => account.id === accountId),
    laneLog,
  });
  const codexAccountBucketsByKey = new Map<string, Map<string, CodexRateLimitSnapshot>>();
  const officialCostByClaudeId = new Map<string, number>();
  const sessionMeterById = new Map<string, StoredSessionMeter>();
  let budgetEvaluation:
    | { kind: 'idle' }
    | { kind: 'running'; settled: Promise<void> }
    | { kind: 'running-queued'; settled: Promise<void>; queued: Promise<void> } = { kind: 'idle' };

  const budgetStateStore = createJsonStateStore<{ paused: BudgetPausedPeriods }>({
    name: 'budget state',
    filePath: budgetStatePath,
    fsPromises,
    nowMs: nowFn,
    warn: laneLog.warn,
    parse: (raw) => {
      const stored = raw && typeof raw === 'object' ? raw as { paused?: unknown } : {};
      return { paused: readPausedPeriods(stored.paused) };
    },
    adopt: (loaded) => {
      const loadedPaused = loaded?.paused ?? { daily: null, monthly: null };
      budgetPausedPeriods = { daily: budgetPausedPeriods.daily ?? loadedPaused.daily, monthly: budgetPausedPeriods.monthly ?? loadedPaused.monthly };
    },
  });

  async function loadPricingSafely(): Promise<PricingResult> {
    try {
      return await loadPricing({ fetchEnabled: true, logger });
    } catch (error) {
      laneLog.warn('pricing load failed', { error: errorMessage(error) });
      return { table: new Map(), source: 'unavailable', fetchedAt: null };
    }
  }

  function armInterval(): void {
    if (stopped || intervalTimer) return;
    intervalTimer = setIntervalFn(onIntervalTick, USAGE_SCAN_INTERVAL_MINUTES * 60 * 1000);
    unrefTimer(intervalTimer);
  }

  function onIntervalTick(): void {
    if (stopped || !scanClient || passSettled !== null) return;
    runPassAndPush().catch(warnPassFailed);
  }

  function start(): Promise<void> {
    if (startPromise) return startPromise;
    if (stopped) return Promise.resolve();
    startRequested = true;
    const startCfg = resolveUsageConfig(config.usage);
    cfg = startCfg;
    lastKey = usageCfgKey(config);
    if (!usageShouldStart(config)) {
      laneLog.note('usage lane not started: disabled by config');
      return Promise.resolve();
    }
    startPromise = (async () => {
      await loadPlanLimits();
      if (budgetStatePath) await loadBudgetState();
      const loadedPricing = await loadPricingSafely();
      if (stopped || cfg !== startCfg) {
        await startPromise;
        return;
      }
      pricing = loadedPricing;
      repriceSessionMeters();
      const client = createUsageScanClient({
        settings: {
          priceByModel: loadedPricing.table,
          retainDays: startCfg.retainDays,
          extraProjectsDirs: startCfg.extraProjectsDirs,
          vendors: USAGE_VENDORS,
          warehousePath,
          warehouseRetainDays: USAGE_WAREHOUSE_RETAIN_DAYS,
          snapshotPath,
          appVersion,
          budget: startCfg.budget,
          lanesPath,
        },
        laneLog,
      });
      scanClient = client;
      await runPassAndPush();
      if (scanClient !== client) {
        await startPromise;
        return;
      }
      armInterval();
    })().catch((error: unknown) => laneLog.warn('start failed', { error: errorMessage(error) }));
    return startPromise;
  }

  function warnPassFailed(error: unknown): void {
    laneLog.warn('pass follow-up failed', { error: errorMessage(error) });
  }

  function runPassAndPush(scopeDirs: string[] | null = null): Promise<void> {
    const pass = runPassAndPushOnce(scopeDirs);
    const settled = pass.catch(() => {}).then(() => {
      if (passSettled === settled) passSettled = null;
    });
    passSettled = settled;
    return pass;
  }

  async function runPassAndPushOnce(scopeDirs: string[] | null): Promise<void> {
    const client = scanClient;
    if (stopped || !client) return;
    const pass = await client.runPass({ scopeDirs }).catch((error: unknown) => {
      if (scanClient === client) laneLog.warn('scan pass failed', { error: errorMessage(error) });
      return null;
    });
    if (!pass || stopped || scanClient !== client) return;

    ingestCodexRateLimits(pass.codexRateLimits);
    ingestCodexAccountRateLimits(pass.codexAccountRateLimits);
    noteIoFailures(pass);
    lastPassOutcome = pass.outcome;
    latestBudgetSpend = pass.budgetSpend;
    telemetry?.captureAiGenerations(pass.generationRollup)
      .catch((error: unknown) => laneLog.warn('ai generation telemetry failed', { error: errorMessage(error) }));
    refreshSessions();
    if (shouldEvaluateBudgetsAfter(pass.outcome)) await evaluateBudgets();
    scheduleContinuation(pass.outcome);
  }

  function noteIoFailures({ outcome, ioFailures, files }: UsageScanPass): void {
    if (outcome === 'io-failed') {
      ioFailureStreak += 1;
      laneLog.warnOnce(`scan-io:${ioFailureStreakId}`, 'scan pass lost files to io errors', { ioFailures, files });
      return;
    }
    if (outcome !== 'complete') return;
    if (ioFailureStreak > 0) ioFailureStreakId += 1;
    ioFailureStreak = 0;
  }

  function shouldEvaluateBudgetsAfter(outcome: PassOutcome): boolean {
    if (outcome === 'io-failed') return shouldEvaluateDespiteIoFailures({ ioFailureStreak, limit: IO_FAILURE_EVALUATION_LIMIT });
    return outcome === 'complete';
  }

  function scheduleContinuation(outcome: PassOutcome): void {
    const delayMs = continuationDelayMs({ outcome, ioFailureStreak, partialMs: PARTIAL_CONTINUE_MS });
    if (delayMs === null) return;
    if (stopped || !scanClient || continueTimer) return;
    continueTimer = setTimeoutFn(() => {
      continueTimer = null;
      if (stopped || !scanClient) return;
      if (passSettled !== null) {
        scheduleContinuation(outcome);
        return;
      }
      runPassAndPush().catch(warnPassFailed);
    }, delayMs);
    unrefTimer(continueTimer);
  }

  let nudgedTranscriptDirs: Set<string> | null = new Set();

  function takeNudgedTranscriptDirs(): string[] | null {
    const scopeDirs = nudgedTranscriptDirs === null ? null : [...nudgedTranscriptDirs];
    nudgedTranscriptDirs = new Set();
    return scopeDirs;
  }

  function noteNudgedTranscript(transcriptPath: string | null): void {
    if (nudgedTranscriptDirs === null) return;
    if (!transcriptPath) {
      nudgedTranscriptDirs = null;
      return;
    }
    nudgedTranscriptDirs.add(path.dirname(transcriptPath));
  }

  const nudge = createCoalescedTimer({
    mode: 'trailing',
    delayMs: NUDGE_DEBOUNCE_MS,
    run: () => {
      if (stopped || !scanClient) return;
      if (passSettled !== null) {
        nudge.schedule();
        return;
      }
      runPassAndPush(takeNudgedTranscriptDirs()).catch(warnPassFailed);
    },
    setTimeoutFn,
    clearTimeoutFn,
  });

  function nudgeSession(transcriptPath: string | null = null): void {
    if (stopped || !scanClient) return;
    noteNudgedTranscript(transcriptPath);
    nudge.schedule();
  }

  function vendorForAgentId(agentId: string | undefined): string {
    if (!agentId || agentId === 'claude-code') return 'claude';
    return agentId;
  }

  function sessionsWithUsage(): { id: string; name: string | undefined; vendor: string; sessionId: string }[] {
    return [...sessions].flatMap(([id, { name, ephemeral, resumeSessionId, agentId }]) => (
      ephemeral || !resumeSessionId ? [] : [{ id, name, vendor: vendorForAgentId(agentId), sessionId: resumeSessionId }]
    ));
  }

  function sessionUsageRows(): SessionsMessage['sessions'] {
    return sessionsWithUsage().flatMap(({ id, name, vendor, sessionId }) => {
      const stats = sessionStatsByKey.get(`${vendor}:${sessionId}`);
      const officialCostUSD = selectOfficialSessionCost(USAGE_COST_MODE, officialCostByClaudeId.get(sessionId));
      if (!stats && officialCostUSD === null) return [];
      const { model, tokens, costUSD, lastHourCostUSD, lastTs, ...inputTokens } = stats ?? STATS_OF_UNREAD_SESSION;
      return [{ id, name, vendor, model, tokens, costUSD, lastHourCostUSD, cacheHitPct: cacheHitPctOf(inputTokens), lastTs, officialCostUSD }];
    });
  }

  function getSessionsMessage(): SessionsMessage | null {
    if (!scanClient) return null;
    return { type: 'usage-sessions', ts: nowFn(), pricingSource: pricing?.source || null, sessions: sessionUsageRows() };
  }

  function pushSessions(): void {
    const message = getSessionsMessage();
    if (!message) return;
    const signature = JSON.stringify(message.sessions);
    if (signature === lastSessionsSignature) return;
    lastSessionsSignature = signature;
    broadcast(message);
  }

  function refreshSessions(): void {
    const client = scanClient;
    if (stopped || !client) return;
    client.sessionStats(sessionsWithUsage().map(({ vendor, sessionId }) => ({ vendor, sessionId })))
      .then((statsByKey) => {
        if (scanClient !== client) return;
        sessionStatsByKey = statsByKey;
        pushSessions();
      })
      .catch((error: unknown) => {
        if (scanClient === client) laneLog.warn('session usage failed', { error: errorMessage(error) });
      });
  }

  function rememberOfficialCost(snapshot: StatuslineSnapshot): void {
    if (!snapshot.claudeSessionId || snapshot.sessionCostUSD === null) return;
    officialCostByClaudeId.delete(snapshot.claudeSessionId);
    officialCostByClaudeId.set(snapshot.claudeSessionId, snapshot.sessionCostUSD);
    if (officialCostByClaudeId.size <= OFFICIAL_COST_CAP) return;
    const oldest = officialCostByClaudeId.keys().next();
    if (!oldest.done) officialCostByClaudeId.delete(oldest.value);
  }

  function callCostOf(modelId: string, contextTokens: number): number | null {
    const resolved = lookupModelPrice(pricing?.table, modelId);
    if (!resolved) return null;
    return costForEntry({ model: modelId, cacheRead: contextTokens }, resolved.price, { costMode: 'calculate' }).costUSD;
  }

  function publishSessionMeter(glimmervoidId: string, reading: SessionMeterReading, pricingModelId: string | null): void {
    const stored = sessionMeterById.get(glimmervoidId);
    if (stored && JSON.stringify(meterReadingOf(stored.message)) === JSON.stringify(reading)) return;
    const message: UnsentServerMessageOf<'session-meter'> = { type: 'session-meter', id: glimmervoidId, ts: nowFn(), ...reading };
    sessionMeterById.delete(glimmervoidId);
    sessionMeterById.set(glimmervoidId, { message, pricingModelId });
    if (sessionMeterById.size > SESSION_METER_CAP) {
      const oldest = sessionMeterById.keys().next();
      if (!oldest.done) sessionMeterById.delete(oldest.value);
    }
    broadcast(message);
  }

  function rememberSessionMeter(payload: unknown, glimmervoidId: string): void {
    const inputs = sessionMeterInputsOf(payload);
    if (!inputs) return;
    const stored = sessionMeterById.get(glimmervoidId);
    if (
      stored
      && stored.pricingModelId === inputs.pricingModelId
      && stored.message.model === inputs.model
      && stored.message.effort === inputs.effort
      && stored.message.contextTokens === inputs.contextTokens
      && stored.message.contextWindow === inputs.contextWindow
      && stored.message.outputStyle === inputs.outputStyle
    ) {
      return;
    }
    const callCostUSD = inputs.pricingModelId !== null && inputs.contextTokens !== null ? callCostOf(inputs.pricingModelId, inputs.contextTokens) : null;
    publishSessionMeter(glimmervoidId, {
      model: inputs.model,
      effort: inputs.effort,
      contextTokens: inputs.contextTokens,
      contextWindow: inputs.contextWindow,
      callCostUSD,
      outputStyle: inputs.outputStyle,
    }, inputs.pricingModelId);
  }

  function repriceSessionMeters(): void {
    for (const [glimmervoidId, { message, pricingModelId }] of [...sessionMeterById]) {
      const reading = meterReadingOf(message);
      const callCostUSD = pricingModelId !== null && reading.contextTokens !== null ? callCostOf(pricingModelId, reading.contextTokens) : null;
      publishSessionMeter(glimmervoidId, { ...reading, callCostUSD }, pricingModelId);
    }
  }

  function getSessionMeterMessages(): UnsentServerMessageOf<'session-meter'>[] {
    return [...sessionMeterById.values()].map((stored) => stored.message);
  }

  function ingestStatusline(payload: unknown, glimmervoidId: string): void {
    if (stopped) return;
    rememberSessionMeter(payload, glimmervoidId);
    if (!cfg.enabled) return;
    const nowMs = nowFn();
    const accountId = sessions.get(glimmervoidId)?.accountIdInUse ?? null;
    const snapshot = normalizeStatuslinePayload(payload, nowMs);
    if (snapshot) {
      rememberOfficialCost(snapshot);
      planLimitReadings.adoptPost('claude', glimmervoidId, accountId, { ...snapshot, isAgentIdle: false });
    }
    const antigravityLimits = normalizeAntigravityQuota(payload, nowMs);
    if (!antigravityLimits) return;
    const isAgentIdle = (payload as { agent_state?: unknown }).agent_state === 'idle';
    planLimitReadings.adoptPost('antigravity', glimmervoidId, accountId, { rateLimits: antigravityLimits, ts: nowMs, sessionCostUSD: null, isAgentIdle });
  }

  function liveCodexSessionOf(agentSessionId: string): WiringSession | null {
    for (const session of sessions.values()) {
      if (session.agentId === CODEX_AGENT_ID && session.hasLivePty === true && session.resumeSessionId === agentSessionId) return session;
    }
    return null;
  }

  function ingestCodexAccountRateLimits(drained: readonly { agentSessionId: string; snapshot: CodexRateLimitSnapshot }[]): void {
    if (stopped || !cfg.enabled) return;
    for (const { agentSessionId, snapshot } of drained) {
      const liveSession = liveCodexSessionOf(agentSessionId);
      if (!liveSession) continue;
      if (snapshot.ts < (liveSession.accountInUseSinceMs ?? Number.POSITIVE_INFINITY)) continue;
      const accountId = liveSession.accountIdInUse ?? null;
      const accountKey = `codex:${accountId ?? ''}`;
      const bucketsById = codexAccountBucketsByKey.get(accountKey) ?? new Map<string, CodexRateLimitSnapshot>();
      const limitId = snapshot.limitId ?? CODEX_PLAN_LIMIT_ID;
      const previousBucket = bucketsById.get(limitId);
      if (previousBucket && snapshot.ts < previousBucket.ts) continue;
      bucketsById.set(limitId, snapshot);
      codexAccountBucketsByKey.set(accountKey, bucketsById);
      const merged = mergeCodexRateLimitBuckets(bucketsById);
      if (merged) planLimitReadings.adopt({ vendor: 'codex', accountId }, merged);
    }
  }

  async function loadPlanLimits(): Promise<void> {
    await planLimitReadings.load();
    for (const { vendor, accountId, ...reading } of planLimitReadings.accountMessages()) {
      if (vendor !== 'codex') continue;
      codexAccountBucketsByKey.set(`codex:${accountId ?? ''}`, codexBucketsOf(reading, reading.ts ?? 0));
    }
  }

  function getAccountPlanLimitsMessages() {
    return cfg.enabled ? planLimitReadings.accountMessages() : [];
  }

  function ingestCodexRateLimits(snapshot: CodexRateLimitSnapshot | null): void {
    if (stopped || !cfg.enabled || !snapshot) return;
    planLimitReadings.adopt({ vendor: 'codex' }, snapshot);
  }

  function getPlanLimitsMessage(vendor: PlanLimitsVendor = 'claude') {
    return cfg.enabled ? planLimitReadings.vendorMessage(vendor) : null;
  }

  function loadBudgetState(): Promise<void> {
    return budgetStateStore.load();
  }

  async function saveBudgetState(): Promise<void> {
    const stored = { paused: budgetPausedPeriods };
    await budgetStateStore.write(stored, () => `${JSON.stringify({ version: 1, ...stored }, null, 2)}\n`);
  }

  async function evaluateBudgetsOnce(): Promise<void> {
    if (stopped || !scanClient || !budgetStatePath) return;

    if (cfg.budget.dailyUsd === null && cfg.budget.monthlyUsd === null) {
      releaseHold();
      return;
    }
    await loadBudgetState();
    if (latestBudgetSpend) holdAtLimit(latestBudgetSpend, lastPassOutcome === 'complete');
    await saveBudgetState();
  }

  function isHeld(): boolean {
    return budgetHold.kind === 'read' && budgetHold.holdReason !== null;
  }

  function releaseHold(): void {
    const wasHeld = isHeld() || budgetHoldReason() !== null;
    budgetHold = { kind: 'read', holdReason: null };
    if (wasHeld) onBudgetHold('end');
  }

  function holdAtLimit(spend: BudgetSpend, isSpendComplete: boolean): void {
    const rowsAtLimit = budgetScopesAtLimit({ budget: cfg.budget, todayUsd: spend.todayUsd, monthUsd: spend.monthUsd });
    if (rowsAtLimit.length === 0) {
      if (isSpendComplete) releaseHold();
      return;
    }
    const holdReason = `the ${rowsAtLimit.map((row) => `${row.scope} spend ${formatBudgetUsd(row.spentUsd)} reached its ${formatBudgetUsd(row.budgetUsd)} budget`).join(' and the ')}, so sessions are paused until the period rolls over`;
    budgetHold = { kind: 'read', holdReason };
    const next = pausedPeriodsAfter(rowsAtLimit, budgetPausedPeriods, { daily: spend.todayKey, monthly: spend.monthKey });
    budgetPausedPeriods = next.paused;
    const phase: BudgetHoldPhase = next.isNewPause ? 'start' : 'continue';
    const pausedNames = onBudgetHold(phase);
    if (phase === 'continue' && pausedNames.length === 0) return;
    laneLog.warn('budget reached, paused sessions', { holdReason, pausedSessions: pausedNames.join(', ') });
  }

  function budgetHoldReason(): string | null {
    if (stopped || !cfg.budget.pauseAtLimit) return null;
    const todayKey = clock.dayKeyOf(nowFn());
    const scopes = pausedScopesInPeriod(budgetPausedPeriods, { daily: todayKey, monthly: todayKey.slice(0, 7) });
    if (scopes.length === 0) return null;
    if (budgetHold.kind === 'read') return budgetHold.holdReason;
    return `the ${scopes.join(' and ')} budget was reached earlier this period, so sessions stay paused until it rolls over`;
  }

  async function flushNudgedSpend(): Promise<void> {
    while (passSettled !== null) await passSettled;
    if (!nudge.isArmed || stopped || !scanClient) return;
    nudge.cancel();
    await runPassAndPush(takeNudgedTranscriptDirs());
  }

  async function readBudgetHoldReason(): Promise<string | null> {
    if (cfg.budget.pauseAtLimit) await flushNudgedSpend();
    if (budgetStatePath && cfg.budget.pauseAtLimit) await loadBudgetState();
    return budgetHoldReason();
  }

  function startBudgetEvaluation(): Promise<void> {
    const evaluation = evaluateBudgetsOnce();
    const settled = evaluation.catch(() => {}).then(() => {
      if (budgetEvaluation.kind === 'running') budgetEvaluation = { kind: 'idle' };
    });
    budgetEvaluation = { kind: 'running', settled };
    return evaluation;
  }

  function evaluateBudgets(): Promise<void> {
    if (budgetEvaluation.kind === 'idle') return startBudgetEvaluation();
    if (budgetEvaluation.kind === 'running-queued') return budgetEvaluation.queued;
    const { settled } = budgetEvaluation;
    const queued = settled.then(() => startBudgetEvaluation());
    budgetEvaluation = { kind: 'running-queued', settled, queued };
    return queued;
  }

  function unavailableReport(requestId: string | null, error: string) {
    return { type: 'usage-report', requestId: requestId || null, ts: nowFn(), error };
  }

  async function startedScan(): Promise<UsageScanClient | null> {
    await start();
    if (!scanClient) await startPromise;
    return scanClient;
  }

  async function reportOfCurrentScan(): Promise<UsageScanReport | null> {
    const client = await startedScan();
    if (!client) return null;
    try {
      return await client.report();
    } catch (error) {
      if (stopped || scanClient === client) throw error;
      const replacingClient = await startedScan();
      return replacingClient ? replacingClient.report() : null;
    }
  }

  async function requestReport(
    { force = false, requestId = null }: { force?: boolean; requestId?: string | null } = {},
  ): Promise<Record<string, unknown>> {
    if (force) {
      await start();
      await runPassAndPush();
    }
    try {
      const scanReport = await reportOfCurrentScan();
      if (!scanReport || !pricing) return unavailableReport(requestId, 'Usage tracking is disabled');
      const { source, fetchedAt } = pricing;
      const { missingModels, resolutionError, ...report } = scanReport;
      lastReportMessage = { type: 'usage-report', requestId: null, ...report, pricing: { source, fetchedAt, missing: missingModels }, warning: resolutionError, error: null };
      return { ...lastReportMessage, requestId: requestId || null };
    } catch (error) {
      if (!stopped) laneLog.warn('report build failed', { error: errorMessage(error) });
      return unavailableReport(requestId, `Usage report failed: ${errorMessage(error)}`);
    }
  }

  function clearTimers(): void {
    if (intervalTimer) {
      clearIntervalFn(intervalTimer);
      intervalTimer = null;
    }
    nudge.cancel();
    if (continueTimer) {
      clearTimeoutFn(continueTimer);
      continueTimer = null;
    }
  }

  function dropScan(): void {
    clearTimers();
    scansClosing = Promise.allSettled([scansClosing, scanClient?.close()]);
    scanClient = null;
    startPromise = null;
    pricing = null;
    sessionStatsByKey = new Map();
    latestBudgetSpend = null;
    lastSessionsSignature = null;
    lastReportMessage = null;
  }

  function restartIfConfigChanged(): void {
    if (usageCfgKey(config) === lastKey) return;
    lastKey = usageCfgKey(config);
    if (stopped || !startRequested) return;
    dropScan();
    start().catch((error: unknown) => laneLog.warn('restart failed', { error: errorMessage(error) }));
  }

  async function stop(): Promise<void> {
    stopped = true;
    const lastStart = startPromise;
    dropScan();
    await Promise.allSettled([lastStart, scansClosing]);
    await planLimitReadings.idle();
  }

  return {
    start,
    stop,
    nudgeSession,
    refreshSessions,
    restartIfConfigChanged,
    getSessionsMessage,
    getCachedReport: () => lastReportMessage,
    requestReport,
    ingestStatusline,
    getPlanLimitsMessage,
    getAccountPlanLimitsMessages,
    getSessionMeterMessages,
    budgetHoldReason,
    readBudgetHoldReason,
  };
}

export { createUsageWiring, resolveUsageConfig, USAGE_WAREHOUSE_RETAIN_DAYS };
