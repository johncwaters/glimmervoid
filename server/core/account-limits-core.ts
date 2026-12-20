import type { AgentAccountLimitWindow, AgentAccountRow } from '../../shared/contracts/agent-account-limits.ts';
import type { AgentAccountStatus } from '../../shared/contracts/agent-accounts.ts';
import type { PlanLimitsVendor } from '../../shared/contracts/control-messages.ts';
import type { PlanLimitBucket, RateLimitWindow } from '../usage/core/usage-statusline-core.ts';

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const FULL_PERCENT = 100;

const VENDOR_BY_AGENT: Readonly<Record<string, PlanLimitsVendor>> = Object.freeze({
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
});

const STATUS_ORDER: readonly AgentAccountRow['status'][] = ['open', 'unknown', 'limited', 'signed-out'];

const ACCOUNTS_NOTE = 'Accounts with room come first, the one whose weekly quota resets soonest on top, because unused quota is lost at its reset. To use one, spawn with its agent and account. unknown means Glimmervoid has read no usage there since it started, so it may well have room. When every account is limited, set a wake for the earliest limitedUntil instead of asking the operator.';

interface AccountPlanLimits {
  vendor: PlanLimitsVendor;
  accountId: string | null;
  ts?: number;
  fiveHour: RateLimitWindow | null;
  sevenDay: RateLimitWindow | null;
  buckets?: readonly PlanLimitBucket[];
}

interface AccountReadings {
  accounts: readonly AgentAccountStatus[];
  planLimits: readonly AccountPlanLimits[];
}

interface AccountOwner {
  agent: string;
  accountId: string | null;
}

interface AccountOwnerRow extends AccountOwner {
  label: string;
  login: Pick<AgentAccountStatus['login'], 'state' | 'reason'>;
}

interface LimitedSessionFacts extends AccountOwner {
  resetsAtMs: number | null;
  waitingSinceMs: number;
}

interface AccountLimitFacts extends AccountReadings {
  limitedSessions: readonly LimitedSessionFacts[];
  caller: AccountOwner;
  nowMs: number;
}

interface LimitPool {
  label: string | null;
  fiveHour: RateLimitWindow | null;
  sevenDay: RateLimitWindow | null;
}

interface LimitVerdict {
  isLimited: boolean;
  untilMs: number | null;
}

const NOT_LIMITED: LimitVerdict = Object.freeze({ isLimited: false, untilMs: null });

function windowAt(window: RateLimitWindow | null, nowMs: number): RateLimitWindow | null {
  if (window === null || window.resetsAtMs === null || window.resetsAtMs > nowMs) return window;
  return { pct: 0, resetsAtMs: null };
}

function poolsOf(reading: AccountPlanLimits | null, nowMs: number): LimitPool[] {
  if (reading === null) return [];
  const pools = reading.buckets ?? [{ label: null, fiveHour: reading.fiveHour, sevenDay: reading.sevenDay }];
  return pools.map(({ label, fiveHour, sevenDay }) => ({ label, fiveHour: windowAt(fiveHour, nowMs), sevenDay: windowAt(sevenDay, nowMs) }));
}

function poolVerdict({ fiveHour, sevenDay }: LimitPool): LimitVerdict {
  const fullWindows = [fiveHour, sevenDay].filter((window) => window !== null && (window.pct ?? 0) >= FULL_PERCENT);
  if (fullWindows.length === 0) return NOT_LIMITED;
  const resets = fullWindows.map((window) => window?.resetsAtMs ?? null).filter((resetsAtMs) => resetsAtMs !== null);
  return { isLimited: true, untilMs: resets.length === fullWindows.length ? Math.max(...resets) : null };
}

function readingVerdict(pools: readonly LimitPool[]): LimitVerdict {
  const verdicts = pools.map(poolVerdict);
  if (verdicts.length === 0 || verdicts.some(({ isLimited }) => !isLimited)) return NOT_LIMITED;
  return { isLimited: true, untilMs: earliestOf(verdicts.map(({ untilMs }) => untilMs)) };
}

function sessionVerdict(limitedSessions: readonly LimitedSessionFacts[], nowMs: number): LimitVerdict {
  const holding = limitedSessions.filter(({ resetsAtMs, waitingSinceMs }) => (resetsAtMs === null ? nowMs - waitingSinceMs < FIVE_HOURS_MS : resetsAtMs > nowMs));
  if (holding.length === 0) return NOT_LIMITED;
  const resets = holding.map(({ resetsAtMs }) => resetsAtMs).filter((resetsAtMs) => resetsAtMs !== null);
  return { isLimited: true, untilMs: resets.length === 0 ? null : Math.max(...resets) };
}

function earliestOf(moments: readonly (number | null)[]): number | null {
  const known = moments.filter((moment) => moment !== null);
  return known.length === 0 ? null : Math.min(...known);
}

function isoOf(moment: number | null | undefined): string | null {
  return moment == null ? null : new Date(moment).toISOString();
}

function windowRowsOf({ label, fiveHour, sevenDay }: LimitPool): AgentAccountLimitWindow[] {
  const named = [{ name: '5-hour' as const, window: fiveHour }, { name: 'weekly' as const, window: sevenDay }];
  return named.flatMap(({ name, window }) => (window === null ? [] : [{ name, pool: label, usedPercent: window.pct, resetsAt: isoOf(window.resetsAtMs) }]));
}

function isSignedOut({ login }: AccountOwnerRow): boolean {
  if (login.state === 'signed-out') return login.reason === null;
  return login.state === 'failed' || login.state === 'connecting';
}

function statusOf(account: AccountOwnerRow, pools: readonly LimitPool[], verdict: LimitVerdict): AgentAccountRow['status'] {
  if (isSignedOut(account)) return 'signed-out';
  if (verdict.isLimited) return 'limited';
  return pools.length === 0 ? 'unknown' : 'open';
}

function isSameOwner(left: AccountOwner, right: AccountOwner): boolean {
  return left.agent === right.agent && left.accountId === right.accountId;
}

function unlistedMachineLogins({ accounts, planLimits }: AccountReadings): AccountOwnerRow[] {
  const readAgents = Object.keys(VENDOR_BY_AGENT).filter((agent) => planLimits.some(({ vendor, accountId }) => vendor === VENDOR_BY_AGENT[agent] && accountId === null));
  return readAgents.filter((agent) => !accounts.some((account) => account.agent === agent)).map((agent) => ({ agent, accountId: null, label: 'machine', login: { state: 'signed-in', reason: null } }));
}

function rankedRowOf(account: AccountOwnerRow, { planLimits, limitedSessions, caller, nowMs }: AccountLimitFacts) {
  const vendor = VENDOR_BY_AGENT[account.agent];
  const reading = planLimits.find((candidate) => candidate.vendor === vendor && candidate.accountId === account.accountId) ?? null;
  const pools = poolsOf(reading, nowMs);
  const hasSeparatePools = vendor === 'antigravity' && pools.length > 1;
  const fromReading = readingVerdict(hasSeparatePools ? pools : pools.slice(0, 1));
  const fromSessions = hasSeparatePools ? NOT_LIMITED : sessionVerdict(limitedSessions.filter((session) => isSameOwner(session, account)), nowMs);
  const verdict = fromSessions.isLimited ? { isLimited: true, untilMs: fromSessions.untilMs ?? fromReading.untilMs } : fromReading;
  const status = statusOf(account, pools, verdict);
  const limitedUntilMs = status === 'limited' ? verdict.untilMs : null;
  const row: AgentAccountRow = {
    agent: account.agent, account: account.label, isCurrent: isSameOwner(caller, account), status,
    limitedUntil: isoOf(limitedUntilMs), windows: pools.flatMap(windowRowsOf), readAt: isoOf(reading?.ts),
  };
  return { row, resetsAtMs: limitedUntilMs ?? earliestOf(pools.map(({ sevenDay }) => sevenDay?.resetsAtMs ?? null)) ?? Number.MAX_SAFE_INTEGER };
}

function accountLimitRows(facts: AccountLimitFacts): AgentAccountRow[] {
  return [...facts.accounts.filter(({ isPending }) => !isPending), ...unlistedMachineLogins(facts)]
    .map((account) => rankedRowOf(account, facts))
    .sort((left, right) => STATUS_ORDER.indexOf(left.row.status) - STATUS_ORDER.indexOf(right.row.status) || left.resetsAtMs - right.resetsAtMs)
    .map(({ row }) => row);
}

export { ACCOUNTS_NOTE, accountLimitRows };
export type { AccountReadings };
