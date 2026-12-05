import { numberOr, positiveNumberOr } from '../../../shared/coerce.ts';

export interface BudgetConfig {
  dailyUsd: number | null;
  monthlyUsd: number | null;
  pauseAtLimit: boolean;
}

type BudgetScope = 'daily' | 'monthly';

export type BudgetPausedPeriods = Record<BudgetScope, string | null>;

interface BudgetStandingRow {
  scope: BudgetScope;
  spentUsd: number;
  budgetUsd: number;
  pct: number;
  tone: 'ok' | 'warn' | 'crit';
}

function normalizeBudgetConfig(raw: { dailyUsd?: unknown; monthlyUsd?: unknown; pauseAtLimit?: unknown } | null | undefined): BudgetConfig {
  if (!raw) return { dailyUsd: null, monthlyUsd: null, pauseAtLimit: false };
  return {
    dailyUsd: positiveNumberOr(raw.dailyUsd, null),
    monthlyUsd: positiveNumberOr(raw.monthlyUsd, null),
    pauseAtLimit: raw.pauseAtLimit === true,
  };
}

function budgetScopesAtLimit({ budget, todayUsd, monthUsd }: { budget: BudgetConfig; todayUsd: unknown; monthUsd: unknown }): BudgetStandingRow[] {
  if (!budget.pauseAtLimit) return [];
  return budgetStanding({ budget, todayUsd, monthUsd }).filter((row) => row.pct >= 100);
}

function pausedPeriodsAfter(rowsAtLimit: readonly BudgetStandingRow[], paused: BudgetPausedPeriods, periodKeyByScope: BudgetPausedPeriods): { paused: BudgetPausedPeriods; isNewPause: boolean } {
  const next = { ...paused };
  let isNewPause = false;
  for (const row of rowsAtLimit) {
    const periodKey = periodKeyByScope[row.scope];
    if (periodKey === null || next[row.scope] === periodKey) continue;
    next[row.scope] = periodKey;
    isNewPause = true;
  }
  return { paused: next, isNewPause };
}

function pausedScopesInPeriod(paused: BudgetPausedPeriods, periodKeyByScope: BudgetPausedPeriods): BudgetScope[] {
  const scopes: BudgetScope[] = ['daily', 'monthly'];
  return scopes.filter((scope) => paused[scope] !== null && paused[scope] === periodKeyByScope[scope]);
}

function readPausedPeriods(raw: unknown): BudgetPausedPeriods {
  const source = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return {
    daily: typeof source.daily === 'string' ? source.daily : null,
    monthly: typeof source.monthly === 'string' ? source.monthly : null,
  };
}

function budgetStanding({ budget, todayUsd, monthUsd }: {
  budget?: { dailyUsd?: unknown; monthlyUsd?: unknown } | null;
  todayUsd?: unknown;
  monthUsd?: unknown;
} = {}): BudgetStandingRow[] {
  const normalizedBudget = normalizeBudgetConfig(budget);
  const rows: BudgetStandingRow[] = [];
  const daily = standingRow('daily', todayUsd, normalizedBudget.dailyUsd);
  if (daily) rows.push(daily);
  const monthly = standingRow('monthly', monthUsd, normalizedBudget.monthlyUsd);
  if (monthly) rows.push(monthly);
  return rows;
}

function standingRow(scope: BudgetScope, spentUsd: unknown, budgetUsd: number | null): BudgetStandingRow | null {
  if (!budgetUsd) return null;
  const pct = pctOfBudget(spentUsd, budgetUsd);
  return {
    scope,
    spentUsd: numberOr(spentUsd, 0),
    budgetUsd,
    pct,
    tone: toneForPct(pct),
  };
}

function pctOfBudget(spentUsd: unknown, budgetUsd: number): number {
  return (numberOr(spentUsd, 0) / budgetUsd) * 100;
}

function toneForPct(pct: number): 'ok' | 'warn' | 'crit' {
  if (pct >= 90) return 'crit';
  if (pct >= 50) return 'warn';
  return 'ok';
}

export { budgetScopesAtLimit, budgetStanding, pausedPeriodsAfter, pausedScopesInPeriod, readPausedPeriods, normalizeBudgetConfig };
