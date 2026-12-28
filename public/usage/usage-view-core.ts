import { elapsedText } from '#shared/display-text.ts';
import { WEEKDAY_NAMES } from '../usage-limit-text-core.ts';
import type { UsageBreakdownRow, UsageCoverageRow, UsageDailyVendorRow, UsageRangeRollup } from '#shared/contracts/usage-report.ts';
import {
  NO_VALUE,
  RANGE_OPTIONS,
  budgetRows,
  formatCount,
  formatPercent,
  formatTokens,
  formatUsd,
  usageErrorLine,
} from './usage-store-core.ts';
import type { PlanLimits, PlanLimitsVendor, UsageReport } from './usage-store-core.ts';
import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { MeterTone } from '../ui/meter-core.ts';
import { counterCells, moneyCounterText } from './counter-core.ts';
import type { CounterCell } from './counter-core.ts';
import { agentIdOf, limitCards, vendorLabelOf } from './limit-cards-core.ts';
import type { AccountLookup, LimitCardModel } from './limit-cards-core.ts';
import { MINOR_LINES_PER_MAJOR, pathThrough, penMarkPath, plotScales, sprocketHoles, verticalGrid } from './strip-geometry-core.ts';
import type { ChartStripGeometry, PlotBox, StripFrame } from './strip-geometry-core.ts';

const LIMIT_SOURCE_LABELS: Readonly<Record<UsageCoverageRow['limitSource'], string>> = Object.freeze({
  statusline: 'Reported by status line',
  transcript: 'Reported in transcripts',
  agentstate: 'Reported by AgentState',
  none: 'Not kept locally',
});

const COST_SOURCE_LABELS: Readonly<Record<UsageCoverageRow['costSource'], string>> = Object.freeze({
  reported: 'Reported by agent',
  'list-price': 'List price',
});

export interface CoverageRowView {
  vendor: string;
  vendorLabel: string;
  filesText: string;
  hasFiles: boolean;
  lastEntryMs: number | null;
  limitSourceText: string;
  hasLimits: boolean;
  costSourceText: string;
}

const LANE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  interactive: 'Interactive',
  'pr-review': 'PR review',
  'team-review': 'PR reviews',
  posthog: 'PostHog',
  'my-prs': 'Keep mergeable',
  workflows: 'Workflows',
  'change-map': 'Change map',
  benchmark: 'Benchmarks',
  'agent-spawn': 'Agent API',
  'task-title': 'Task titles',
  director: 'Studio director',
  other: 'Other',
});

function laneLabelOf(lane: string): string {
  return LANE_LABELS[lane] ?? lane;
}

function spendDeltaText(
  rangeKey: UsageRangeKey,
  currentCostUSD: number,
  previousCostUSD: number | null,
): string {
  if (previousCostUSD === null || previousCostUSD <= 0) return 'No prior period to compare';
  const pct = Math.round(((currentCostUSD - previousCostUSD) / previousCostUSD) * 100);
  const priorLabel = rangeKey === 'today' ? 'yesterday' : (rangeKey === 'week' ? 'the 7 days before' : 'the 30 days before');
  if (pct === 0) return `Flat on ${priorLabel}`;
  const direction = pct > 0 ? 'up' : 'down';
  return `${direction} ${Math.abs(pct)}% on ${priorLabel}`;
}

function shortProjectLabel(project: string): string {
  const normalized = project.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return normalized || '<unknown>';
  return parts.slice(-2).join('/');
}

function noLocalLimitsNote(coverage: readonly UsageCoverageRow[] | null | undefined): string {
  const rows = coverage ?? [];
  const names = rows.filter((row) => row.limitSource === 'none' && row.files > 0).map((row) => vendorLabelOf(row.vendor));
  if (names.length === 0) return '';
  const joined = names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
  return `No plan limits on this machine for ${joined}: ${names.length === 1 ? 'it keeps' : 'they keep'} no limit data locally, so only spend shows below.`;
}

function coverageRows(report: UsageReport | null | undefined): CoverageRowView[] {
  const rows = report?.coverage ?? [];
  return rows.map((row) => ({
    vendor: row.vendor,
    vendorLabel: vendorLabelOf(row.vendor),
    filesText: row.files > 0 ? `${formatCount(row.files)} ${row.files === 1 ? 'file' : 'files'}` : 'Not found',
    hasFiles: row.files > 0,
    lastEntryMs: row.lastEntryMs,
    limitSourceText: LIMIT_SOURCE_LABELS[row.limitSource],
    hasLimits: row.limitSource !== 'none',
    costSourceText: row.costSource === 'reported' ? `Reported by ${vendorLabelOf(row.vendor)}` : COST_SOURCE_LABELS[row.costSource],
  }));
}

const CONTEXT_STRIP_FRAME: StripFrame = { width: 110, height: 26, scaleMaxPct: 100 };
const SPEND_STRIP_FRAME: StripFrame = { width: 860, height: 190, scaleMaxPct: 115 };
const CONTEXT_PEN_SHARE = 0.92;
const CONTEXT_GRID_COLUMNS = 8;
const SPEND_TARGET_TICK_COUNT = 3;
const SPEND_AMOUNT_LABEL_MAX_DAYS = 10;
function contextStripGeometry(contextPct: number, frame: StripFrame): ChartStripGeometry {
  const box: PlotBox = { left: 2, right: frame.width - 2, top: 4, bottom: frame.height - 3 };
  const { xOf, yOf } = plotScales(box, frame.scaleMaxPct);
  const penX = xOf(CONTEXT_PEN_SHARE);
  const limitY = yOf(100);
  return {
    width: frame.width,
    height: frame.height,
    paper: { x: 0.5, y: 0.5, width: frame.width - 1, height: frame.height - 1 },
    minorLines: Array.from({ length: CONTEXT_GRID_COLUMNS - 1 }, (_slot, columnIndex) => {
      const gridX = xOf((columnIndex + 1) / CONTEXT_GRID_COLUMNS);
      return { x1: gridX, y1: box.top, x2: gridX, y2: box.bottom };
    }),
    limitLine: { x1: box.left, y1: limitY, x2: box.right, y2: limitY },
    inkPath: pathThrough([[box.left, box.bottom], [penX, yOf(contextPct)]]),
    carriage: { x1: penX, y1: 1, x2: penX, y2: frame.height - 1 },
  };
}

function dayTotalCost(day: UsageDailyVendorRow): number {
  let totalUsd = 0;
  for (const amount of Object.values(day.costByVendor)) totalUsd += amount;
  return totalUsd;
}

function weekdayOfDayKey(dayKey: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
}

function dayLabelOf(dayKey: string, dayCount: number): string {
  if (dayCount > SPEND_AMOUNT_LABEL_MAX_DAYS) return String(Number(dayKey.slice(8, 10)) || dayKey);
  const weekday = weekdayOfDayKey(dayKey);
  if (weekday === null) return dayKey;
  return WEEKDAY_NAMES[weekday] ?? dayKey;
}

function spendTickStep(scaleTopUsd: number): number {
  const rawStep = scaleTopUsd / SPEND_TARGET_TICK_COUNT;
  if (!(rawStep > 0)) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  return [1, 2, 5, 10].map((multiple) => multiple * magnitude).find((candidate) => candidate >= rawStep) ?? 10 * magnitude;
}

function tickUsdText(usd: number, step: number): string {
  return step >= 1 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`;
}

function spendTraceGeometry(daily: readonly UsageDailyVendorRow[], frame: StripFrame): ChartStripGeometry {
  const box: PlotBox = { left: 40, right: frame.width - 24, top: 24, bottom: frame.height - 40 };
  const dayCount = daily.length;
  const totals = daily.map(dayTotalCost);
  const peakUsd = Math.max(0, ...totals);
  const step = spendTickStep((peakUsd * frame.scaleMaxPct) / 100);
  const scaleMaxUsd = Math.max(step, Math.ceil((peakUsd * frame.scaleMaxPct) / 100 / step) * step);
  const scales = plotScales(box, scaleMaxUsd);
  const xOf = (dayPosition: number) => scales.xOf(dayPosition / Math.max(dayCount, 1));
  const { yOf } = scales;
  const tickValues = Array.from({ length: Math.round(scaleMaxUsd / step) + 1 }, (_slot, tickIndex) => tickIndex * step);
  const grid = verticalGrid(box, Math.max(dayCount, 1) * MINOR_LINES_PER_MAJOR);
  const peakIndex = totals.indexOf(peakUsd);
  const showsEveryAmount = dayCount <= SPEND_AMOUNT_LABEL_MAX_DAYS;
  const dayPoints = totals.map((totalUsd, dayIndex): readonly [number, number] => [xOf(dayIndex + 0.5), yOf(totalUsd)]);
  const lastPoint = dayPoints.at(-1) ?? null;
  return {
    width: frame.width,
    height: frame.height,
    paper: { x: box.left, y: 8, width: box.right - box.left, height: frame.height - 22 },
    holes: [...sprocketHoles(box, 15), ...sprocketHoles(box, frame.height - 21)],
    minorLines: [
      ...grid.minorLines,
      ...tickValues.slice(0, -1).map((tickUsd) => ({ x1: box.left, y1: yOf(tickUsd + step / 2), x2: box.right, y2: yOf(tickUsd + step / 2) })),
    ],
    majorLines: [
      ...grid.majorLines,
      ...tickValues.map((tickUsd) => ({ x1: box.left, y1: yOf(tickUsd), x2: box.right, y2: yOf(tickUsd) })),
    ],
    axisLabels: tickValues.map((tickUsd) => ({ x: box.left - 6, y: yOf(tickUsd) + 3, text: tickUsdText(tickUsd, step), anchor: 'end' as const })),
    dayLabels: daily.map((day, dayIndex) => ({ x: xOf(dayIndex + 0.5), y: box.bottom + 13, text: dayLabelOf(day.day, dayCount), anchor: 'middle' as const })),
    valueLabels: totals.flatMap((totalUsd, dayIndex) => (totalUsd > 0 && (showsEveryAmount || dayIndex === peakIndex)
      ? [{ x: xOf(dayIndex + 0.5), y: yOf(totalUsd) - 8, text: formatUsd(totalUsd), anchor: 'middle' as const }]
      : [])),
    inkPath: lastPoint === null ? '' : pathThrough([[box.left, yOf(totals[0] ?? 0)], ...dayPoints, [box.right, lastPoint[1]]]),
    carriage: lastPoint === null ? undefined : { x1: box.right, y1: 8, x2: box.right, y2: frame.height - 14 },
    penPath: lastPoint === null ? undefined : penMarkPath(box.right, lastPoint[1], 10),
  };
}

function spendTraceLabel(daily: readonly UsageDailyVendorRow[]): string {
  if (daily.length === 0) return 'Daily spend: no days in this range';
  const dayTexts = daily.map((day) => `${day.day}${day.source === 'history' ? ' (history)' : ''} ${formatUsd(dayTotalCost(day))}`);
  return `Daily spend: ${dayTexts.join(', ')}`;
}

export type BreakdownTab = 'agent' | 'model' | 'project' | 'lane';

const BREAKDOWN_OPTIONS: readonly { value: BreakdownTab; label: string }[] = Object.freeze([
  { value: 'agent', label: 'Agent' },
  { value: 'model', label: 'Model' },
  { value: 'project', label: 'Project' },
  { value: 'lane', label: 'Lane' },
]);

const BREAKDOWN_NAMERS: Readonly<Record<BreakdownTab, (label: string) => string>> = Object.freeze({
  agent: vendorLabelOf,
  model: (label: string) => label,
  project: shortProjectLabel,
  lane: laneLabelOf,
});

function breakdownOptionsFor(range: UsageRangeRollup): readonly { value: BreakdownTab; label: string }[] {
  if (range.byLane !== null) return BREAKDOWN_OPTIONS;
  return BREAKDOWN_OPTIONS.filter((option) => option.value !== 'lane');
}

function breakdownRowsFor(range: UsageRangeRollup, tab: BreakdownTab): UsageBreakdownRow[] {
  if (tab === 'agent') return range.byAgent;
  if (tab === 'model') return range.byModel;
  if (tab === 'project') return range.byProject;
  return range.byLane ?? [];
}

export interface TapeLine {
  key: string;
  name: string;
  cost: string;
  share: string;
  detail: string;
}

const TAPE_AMOUNT_COLUMNS = 9;
const TAPE_SHARE_COLUMNS = 4;
const FIGURE_SPACE = String.fromCharCode(0x2007);

function tapeAmountText(usd: number): string {
  return formatUsd(usd).replace('$', '').padStart(TAPE_AMOUNT_COLUMNS, FIGURE_SPACE);
}

function tapeLines(rows: readonly UsageBreakdownRow[], totalUsd: number, tab: BreakdownTab): TapeLine[] {
  const nameOf = BREAKDOWN_NAMERS[tab];
  return rows.map((row) => {
    return {
      key: row.key,
      name: nameOf(row.label),
      cost: tapeAmountText(row.costUSD),
      share: (totalUsd > 0 ? formatPercent((row.costUSD / totalUsd) * 100) : NO_VALUE).padStart(TAPE_SHARE_COLUMNS, FIGURE_SPACE),
      detail: `in ${formatTokens(row.input)}  out ${formatTokens(row.output)}  cache ${formatPercent(row.cacheHitPct)}  ${formatCount(row.sessions)} sess`,
    };
  });
}

interface BudgetMeterView {
  key: string;
  text: string;
  meterLabel: string;
  value: number;
  tone: MeterTone;
}

function budgetMeterTone(tone: string): MeterTone {
  if (tone === 'crit' || tone === 'fail') return 'failed';
  if (tone === 'warn') return 'waiting';
  return 'accent';
}

function budgetScopeLabel(scope: string): string {
  if (scope === 'daily') return 'Today';
  if (scope === 'monthly') return 'This month';
  return scope;
}

function budgetMeters(report: UsageReport): BudgetMeterView[] {
  return budgetRows(report).map((row) => {
    const scopeLabel = budgetScopeLabel(row.scope);
    const pct = Number.isFinite(row.pct) ? Math.min(Math.max(row.pct, 0), 100) : 0;
    return {
      key: row.scope,
      text: `${scopeLabel} ${formatUsd(row.spentUsd)} of ${formatUsd(row.budgetUsd)}`,
      meterLabel: `${scopeLabel} budget`,
      value: pct / 100,
      tone: budgetMeterTone(row.tone),
    };
  });
}

type UsageSessionRow = ServerMessageOf<'usage-sessions'>['sessions'][number];

interface SessionMeterView {
  model: string | null;
  contextTokens: number | null;
  contextWindow: number | null;
}

export interface RunningRowView {
  id: string;
  name: string;
  agent: string;
  agentMarkId: string | null;
  model: string;
  isModelKnown: boolean;
  contextText: string;
  contextStrip: ChartStripGeometry | null;
  lastHourText: string;
  sessionCostText: string;
  cacheHitText: string;
}

function contextPctOf(meter: SessionMeterView | null): number | null {
  if (!meter || meter.contextTokens === null || meter.contextWindow === null || meter.contextWindow <= 0) return null;
  return Math.round((meter.contextTokens / meter.contextWindow) * 100);
}

function hasRecordedUsage(row: UsageSessionRow): boolean {
  return row.tokens > 0 || row.costUSD > 0 || (row.lastHourCostUSD ?? 0) > 0 || (row.officialCostUSD ?? 0) > 0;
}

function compareRunningRows(left: UsageSessionRow, right: UsageSessionRow): number {
  const hourDiff = (right.lastHourCostUSD ?? 0) - (left.lastHourCostUSD ?? 0);
  if (hourDiff !== 0) return hourDiff;
  return (right.officialCostUSD ?? right.costUSD) - (left.officialCostUSD ?? left.costUSD);
}

function runningRows(
  sessions: readonly UsageSessionRow[],
  meterOf: (sessionId: string) => SessionMeterView | null,
): RunningRowView[] {
  return sessions.filter(hasRecordedUsage).sort(compareRunningRows).map((row) => {
    const meter = meterOf(row.id);
    const contextPct = contextPctOf(meter);
    const model = meter?.model || row.model || NO_VALUE;
    return {
      id: row.id,
      name: row.name || row.id,
      agent: row.vendor ? vendorLabelOf(row.vendor) : NO_VALUE,
      agentMarkId: row.vendor ? agentIdOf(row.vendor) : null,
      model,
      isModelKnown: model !== NO_VALUE,
      contextText: formatPercent(contextPct),
      contextStrip: contextPct === null ? null : contextStripGeometry(contextPct, CONTEXT_STRIP_FRAME),
      lastHourText: formatUsd(row.lastHourCostUSD ?? 0),
      sessionCostText: formatUsd(row.officialCostUSD ?? row.costUSD),
      cacheHitText: formatPercent(row.cacheHitPct),
    };
  });
}

export function agoTextAt(stampMs: number | null | undefined, now: number): string {
  if (typeof stampMs !== 'number' || !Number.isFinite(stampMs) || stampMs <= 0) return 'never';
  return `${elapsedText(now - stampMs, { rounding: 'round', wording: 'compact', suffix: '', justNowBelowSeconds: 0 })} ago`;
}

export function scanAgeText(scanTs: number | null, now: number): string {
  if (scanTs === null || scanTs <= 0) return '';
  return `Transcripts scanned ${agoTextAt(scanTs, now)}`;
}

export function reportedText(reportedAtMs: number, isStale: boolean, now: number): string {
  return `${isStale ? 'Last reported' : 'Reported'} ${agoTextAt(reportedAtMs, now)}`;
}

export type UsageRangeKey = 'today' | 'week' | 'month';

export interface UsageRefreshStatus {
  text: string;
  isPending: boolean;
  hasFailure: boolean;
}

export interface SpendView {
  rangeKey: UsageRangeKey;
  rangeOptions: readonly { value: UsageRangeKey; label: string }[];
  totalText: string;
  totalCells: CounterCell[];
  deltaText: string;
  trace: ChartStripGeometry;
  traceLabel: string;
  budgets: BudgetMeterView[];
  tabOptions: readonly { value: BreakdownTab; label: string }[];
  activeTab: BreakdownTab;
  tapeLines: TapeLine[];
  tapeTotal: string;
  missingPriceNote: string;
}

function missingPriceNoteOf(report: UsageReport): string {
  const missingModels = report.pricing?.missing ?? [];
  if (missingModels.length === 0) return '';
  const noun = missingModels.length === 1 ? 'model has' : 'models have';
  return `${missingModels.length} ${noun} no list price and count as $0: ${missingModels.join(', ')}.`;
}

function spendView(report: UsageReport, range: UsageRangeRollup, rangeKey: UsageRangeKey, requestedTab: BreakdownTab): SpendView {
  const tabOptions = breakdownOptionsFor(range);
  const activeTab = tabOptions.some((option) => option.value === requestedTab) ? requestedTab : 'agent';
  const totalCounterText = moneyCounterText(range.costUSD);
  return {
    rangeKey,
    rangeOptions: RANGE_OPTIONS,
    totalText: formatUsd(range.costUSD),
    totalCells: counterCells(totalCounterText, totalCounterText.indexOf('.') + 1),
    deltaText: spendDeltaText(rangeKey, range.costUSD, range.previousCostUSD),
    trace: spendTraceGeometry(range.daily, SPEND_STRIP_FRAME),
    traceLabel: spendTraceLabel(range.daily),
    budgets: budgetMeters(report),
    tabOptions,
    activeTab,
    tapeLines: tapeLines(breakdownRowsFor(range, activeTab), range.costUSD, activeTab),
    tapeTotal: tapeAmountText(range.costUSD),
    missingPriceNote: missingPriceNoteOf(report),
  };
}

interface UsagePanelInput {
  report: UsageReport | null;
  sessions: readonly UsageSessionRow[];
  planLimitsByVendor: Readonly<Record<PlanLimitsVendor, PlanLimits | null>>;
  accountPlanLimits: readonly PlanLimits[];
  rangeKey: UsageRangeKey;
  breakdownTab: BreakdownTab;
  meterOf: (sessionId: string) => SessionMeterView | null;
  accounts: AccountLookup;
}

export interface UsagePanelView {
  unavailableText: string | null;
  warning: string | null;
  scanTs: number | null;
  limitCards: LimitCardModel[];
  missingLimitsNote: string;
  runningRows: RunningRowView[];
  spend: SpendView | null;
  coverage: CoverageRowView[] | null;
  isScanning: boolean;
}

export function usagePanelView(input: UsagePanelInput, now: number): UsagePanelView {
  const { report } = input;
  const ranges = report?.ranges;
  return {
    unavailableText: usageErrorLine(report) || null,
    warning: report?.warning ?? null,
    scanTs: typeof report?.ts === 'number' && report.ts > 0 ? report.ts : null,
    limitCards: limitCards(input.planLimitsByVendor, input.accountPlanLimits, now, input.accounts),
    missingLimitsNote: noLocalLimitsNote(report?.coverage),
    runningRows: runningRows(input.sessions, input.meterOf),
    spend: report && ranges ? spendView(report, ranges[input.rangeKey], input.rangeKey, input.breakdownTab) : null,
    coverage: report?.coverage ? coverageRows(report) : null,
    isScanning: report === null,
  };
}

export const NO_LIMITS_TEXT = 'No agent has reported plan limits yet. Limits appear automatically after a Claude Code, Codex or Antigravity CLI turn.';

export { NO_VALUE };
