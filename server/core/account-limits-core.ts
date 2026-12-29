import type { AgentAccountLimitWindow, AgentAccountRow } from '../../shared/contracts/agent-account-limits.ts';
import type { AgentAccountStatus } from '../../shared/contracts/agent-accounts.ts';
import type { PlanLimitsVendor, SignInAgent } from '../../shared/contracts/control-messages.ts';
import { NOT_LIMITED, earliestMomentOf, poolsOfReading, verdictOfPools } from '../../shared/plan-limits-core.ts';
import type { LimitPool, LimitVerdict } from '../../shared/plan-limits-core.ts';
import type { PlanLimitBucket, RateLimitWindow } from '../usage/core/usage-statusline-core.ts';

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

const VENDOR_BY_AGENT: Readonly<Record<string, PlanLimitsVendor>> = Object.freeze({
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
});

const AGENT_CHECKED_FOR_ONE_PROVIDER: SignInAgent = 'pi';

const STATUS_ORDER: readonly AgentAccountRow['status'][] = ['open', 'unknown', 'limited', 'signed-out'];

const ACCOUNTS_NOTE = 'Accounts with room come first, the one whose weekly quota resets soonest on top, because unused quota is lost at its reset. To use one, spawn with its agent and account. unknown means Glimmervoid holds no current usage reading for it, so it may well have room. When every account is limited, set a wake for the earliest limitedUntil instead of asking the operator.';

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

function sessionVerdict(limitedSessions: readonly LimitedSessionFacts[], nowMs: number): LimitVerdict {
  const holding = limitedSessions.filter(({ resetsAtMs, waitingSinceMs }) => (resetsAtMs === null ? nowMs - waitingSinceMs < FIVE_HOURS_MS : resetsAtMs > nowMs));
  if (holding.length === 0) return NOT_LIMITED;
  const resets = holding.map(({ resetsAtMs }) => resetsAtMs).filter((resetsAtMs) => resetsAtMs !== null);
  return { isLimited: true, untilMs: resets.length === 0 ? null : Math.max(...resets) };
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
  const pools = poolsOfReading(reading, nowMs);
  const hasSeparatePools = vendor === 'antigravity' && pools.length > 1;
  const fromReading = verdictOfPools(hasSeparatePools ? pools : pools.slice(0, 1));
  const fromSessions = hasSeparatePools ? NOT_LIMITED : sessionVerdict(limitedSessions.filter((session) => isSameOwner(session, account)), nowMs);
  const verdict = fromSessions.isLimited ? { isLimited: true, untilMs: fromSessions.untilMs ?? fromReading.untilMs } : fromReading;
  const status = statusOf(account, pools, verdict);
  const limitedUntilMs = status === 'limited' ? verdict.untilMs : null;
  const row: AgentAccountRow = {
    agent: account.agent, account: account.label, isCurrent: isSameOwner(caller, account), status,
    limitedUntil: isoOf(limitedUntilMs), windows: pools.flatMap(windowRowsOf), readAt: isoOf(reading?.ts),
  };
  return { row, resetsAtMs: limitedUntilMs ?? earliestMomentOf(pools.map(({ sevenDay }) => sevenDay?.resetsAtMs ?? null)) ?? Number.MAX_SAFE_INTEGER };
}

function isListed({ agent, isPending, login }: AgentAccountStatus): boolean {
  return !isPending && (agent !== AGENT_CHECKED_FOR_ONE_PROVIDER || login.state === 'signed-in');
}

function accountLimitRows(facts: AccountLimitFacts): AgentAccountRow[] {
  return [...facts.accounts.filter(isListed), ...unlistedMachineLogins(facts)]
    .map((account) => rankedRowOf(account, facts))
    .sort((left, right) => STATUS_ORDER.indexOf(left.row.status) - STATUS_ORDER.indexOf(right.row.status) || left.resetsAtMs - right.resetsAtMs)
    .map(({ row }) => row);
}

export { ACCOUNTS_NOTE, accountLimitRows };
export type { AccountReadings };
