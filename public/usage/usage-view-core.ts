import { clock } from '#shared/clock.ts';
import { numberOr, textOr } from '#shared/coerce.ts';
import { elapsedText } from '#shared/display-text.ts';
import type { UsageBreakdownRow, UsageCoverageRow, UsageDailyVendorRow, UsageRangeRollup } from '#shared/contracts/usage-report.ts';
import {
  NO_VALUE,
  RANGE_OPTIONS,
  budgetRows,
  formatCount,
  formatTokens,
  formatUsd,
  planLimitsBucketsOf,
  planLimitsVendorOf,
  planWindowOf,
  usageErrorLine,
} from './usage-store-core.ts';
import type { PlanLimits, PlanLimitsVendor, UsageReport } from './usage-store-core.ts';
import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { MeterTone } from '../ui/meter-core.ts';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PLAN_LIMIT_STALE_MS = HOUR_MS;
const PROJECTION_MIN_ELAPSED_PCT = 10;
const PACE_WARN_PCT = 80;
const PACE_FAIL_PCT = 100;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const VENDOR_LABELS: Readonly<Record<string, string>> = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  kimi: 'Kimi Code',
  antigravity: 'Antigravity',
  pi: 'pi',
  opencode: 'OpenCode',
  grok: 'Grok',
});

const PACE_WINDOW_SPECS: Readonly<Record<'fiveHour' | 'sevenDay', { lengthMs: number; label: string; shortLabel: string }>> = Object.freeze({
  fiveHour: { lengthMs: 5 * HOUR_MS, label: '5 hour window', shortLabel: '5 hour' },
  sevenDay: { lengthMs: 7 * DAY_MS, label: 'weekly window', shortLabel: 'Weekly' },
});

const LIMIT_SOURCE_LABELS: Readonly<Record<UsageCoverageRow['limitSource'], string>> = Object.freeze({
  statusline: 'Reported by status line',
  transcript: 'Reported in transcripts',
  account: 'Read from Kimi account',
  agentstate: 'Reported by AgentState',
  none: 'Not kept locally',
});

const COST_SOURCE_LABELS: Readonly<Record<UsageCoverageRow['costSource'], string>> = Object.freeze({
  reported: 'Reported by agent',
  'list-price': 'List price',
});

type PaceTone = 'ok' | 'warn' | 'fail';

interface LimitWindowView {
  key: 'fiveHour' | 'sevenDay';
  label: string;
  shortLabel: string;
  usedPct: number;
  elapsedPct: number | null;
  projectedPct: number | null;
  runsOutAtMs: number | null;
  resetsAtMs: number | null;
  tone: PaceTone;
}

interface LimitCardView {
  key: string;
  vendor: PlanLimitsVendor;
  vendorLabel: string;
  accountId: string | null;
  reportedAtMs: number | null;
  isStale: boolean;
  tone: PaceTone;
  binding: LimitWindowView;
  other: LimitWindowView | null;
}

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

function vendorLabelOf(vendor: string): string {
  return VENDOR_LABELS[vendor] ?? vendor;
}

function laneLabelOf(lane: string): string {
  return LANE_LABELS[lane] ?? lane;
}

function spendDeltaText(
  rangeKey: 'today' | 'week' | 'month',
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

function isUsageUnavailable(report: UsageReport | null | undefined): boolean {
  return usageErrorLine(report).length > 0;
}

function formatPercent(value: unknown): string {
  const numeric = numberOr(value, null);
  if (numeric === null) return NO_VALUE;
  return `${Math.round(numeric)}%`;
}

function paceToneOf(usedPct: number, projectedPct: number | null): PaceTone {
  if (usedPct >= PACE_FAIL_PCT) return 'fail';
  if (usedPct >= PACE_WARN_PCT) return 'warn';
  if (projectedPct !== null && projectedPct >= PACE_WARN_PCT) return 'warn';
  return 'ok';
}

function elapsedShareOf(lengthMs: number, resetsAtMs: number | null, now: number): number | null {
  if (resetsAtMs === null || resetsAtMs <= 0) return null;
  const startMs = resetsAtMs - lengthMs;
  return Math.min(Math.max(((now - startMs) / lengthMs) * 100, 0), 100);
}

function buildLimitWindow(
  key: 'fiveHour' | 'sevenDay',
  planLimits: PlanLimits,
  now: number,
): LimitWindowView | null {
  const window = planWindowOf(planLimits, key);
  if (!window || window.pct === null) return null;
  if (window.resetsAtMs !== null && window.resetsAtMs <= now) return null;
  const spec = PACE_WINDOW_SPECS[key];
  const elapsedPct = elapsedShareOf(spec.lengthMs, window.resetsAtMs, now);
  const canProject = elapsedPct !== null && elapsedPct >= PROJECTION_MIN_ELAPSED_PCT && window.pct < PACE_FAIL_PCT;
  const projectedPct = canProject ? window.pct / (elapsedPct / 100) : null;
  const startMs = window.resetsAtMs !== null ? window.resetsAtMs - spec.lengthMs : null;
  const runsOutAtMs = projectedPct !== null && projectedPct >= PACE_FAIL_PCT && startMs !== null
    ? Math.round(startMs + (spec.lengthMs * 100) / projectedPct)
    : null;
  return {
    key,
    label: spec.label,
    shortLabel: spec.shortLabel,
    usedPct: window.pct,
    elapsedPct,
    projectedPct,
    runsOutAtMs,
    resetsAtMs: window.resetsAtMs,
    tone: paceToneOf(window.pct, projectedPct),
  };
}

function windowPressure(window: LimitWindowView): number {
  return Math.max(window.usedPct, window.projectedPct ?? 0);
}

function cardPressure(card: LimitCardView): number {
  return windowPressure(card.binding);
}

function buildLimitCardFromReading(
  reading: PlanLimits,
  now: number,
  bucket?: { id: string; label: string; isSoleDefault: boolean },
): LimitCardView | null {
  const vendor = planLimitsVendorOf(reading);
  const fiveHour = buildLimitWindow('fiveHour', reading, now);
  const sevenDay = buildLimitWindow('sevenDay', reading, now);
  const windows = [fiveHour, sevenDay].filter((window): window is LimitWindowView => window !== null);
  if (windows.length === 0) return null;
  windows.sort((left, right) => windowPressure(right) - windowPressure(left) || right.usedPct - left.usedPct);
  const [binding, other = null] = windows;
  const reportedAtMs = numberOr(reading.ts, null);
  const isStale = reportedAtMs !== null && now - reportedAtMs >= PLAN_LIMIT_STALE_MS;
  const accountId = textOr(reading.accountId, null);
  const baseVendorLabel = vendorLabelOf(vendor);
  const showBucketKey = bucket !== undefined && !bucket.isSoleDefault;
  const key = showBucketKey ? `${vendor}:${accountId ?? 'default'}:${bucket.id}` : `${vendor}:${accountId ?? 'default'}`;
  const showBucketLabel = showBucketKey && bucket.label.toLowerCase() !== baseVendorLabel.toLowerCase();
  const vendorLabel = showBucketLabel ? `${baseVendorLabel} / ${bucket.label}` : baseVendorLabel;
  return {
    key,
    vendor,
    vendorLabel,
    accountId,
    reportedAtMs,
    isStale,
    tone: binding.tone,
    binding,
    other,
  };
}

function buildLimitCardsFromReading(reading: PlanLimits, now: number): LimitCardView[] {
  const buckets = planLimitsBucketsOf(reading);
  if (buckets.length === 0) {
    const singleCard = buildLimitCardFromReading(reading, now);
    return singleCard ? [singleCard] : [];
  }
  const vendor = planLimitsVendorOf(reading);
  const cards: LimitCardView[] = [];
  for (const bucket of buckets) {
    const isSoleDefault = buckets.length === 1 && bucket.id === vendor;
    const card = buildLimitCardFromReading(
      { ...reading, fiveHour: bucket.fiveHour ?? null, sevenDay: bucket.sevenDay ?? null },
      now,
      { id: bucket.id, label: bucket.label, isSoleDefault },
    );
    if (card) cards.push(card);
  }
  return cards;
}

export function limitCards(
  planLimitsByVendor: Readonly<Record<PlanLimitsVendor, PlanLimits | null>>,
  accountPlanLimits: readonly PlanLimits[],
  now: number,
): LimitCardView[] {
  const accountsByVendor = new Map<PlanLimitsVendor, PlanLimits[]>();
  for (const reading of accountPlanLimits) {
    const vendor = planLimitsVendorOf(reading);
    const list = accountsByVendor.get(vendor) ?? [];
    list.push(reading);
    accountsByVendor.set(vendor, list);
  }
  const cards: LimitCardView[] = [];
  for (const vendor of ['claude', 'codex', 'kimi', 'antigravity'] as const) {
    const accountCards = (accountsByVendor.get(vendor) ?? [])
      .flatMap((reading) => buildLimitCardsFromReading(reading, now));
    if (accountCards.length > 0) {
      cards.push(...accountCards);
      continue;
    }
    const globalReading = planLimitsByVendor[vendor];
    if (globalReading) cards.push(...buildLimitCardsFromReading(globalReading, now));
  }
  return cards.sort((left, right) => cardPressure(right) - cardPressure(left) || left.vendorLabel.localeCompare(right.vendorLabel));
}

export function resetClockText(resetsAtMs: number | null, now: number): string {
  if (resetsAtMs === null || !Number.isFinite(resetsAtMs) || resetsAtMs <= 0 || Math.abs(resetsAtMs) > 8.64e15) return '';
  const hourMinuteText = clock.format(resetsAtMs, 'hour-minute');
  if (clock.dayKeyOf(resetsAtMs) === clock.dayKeyOf(now)) return hourMinuteText;
  const resetParts = clock.partsOf(resetsAtMs);
  if (resetsAtMs - now < 7 * DAY_MS && resetParts.weekday !== clock.partsOf(now).weekday) {
    return `${WEEKDAY_NAMES[resetParts.weekday]} ${hourMinuteText}`;
  }
  return `${MONTH_NAMES[resetParts.month - 1]} ${resetParts.day} ${hourMinuteText}`;
}

function projectionLineText(window: LimitWindowView, now: number): string {
  const resetText = resetClockText(window.resetsAtMs, now);
  if (window.usedPct >= PACE_FAIL_PCT) {
    return resetText ? `Limit reached, resets ${resetText}` : 'Limit reached';
  }
  if (window.runsOutAtMs !== null) {
    const runOutClock = resetClockText(window.runsOutAtMs, now);
    if (runOutClock && resetText) return `Runs out about ${runOutClock}, resets ${resetText}`;
    if (runOutClock) return `Runs out about ${runOutClock}`;
  }
  if (window.projectedPct !== null) {
    const projected = `${Math.round(window.projectedPct)}%`;
    return resetText ? `About ${projected} at reset, ${resetText}` : `About ${projected} at reset`;
  }
  return resetText ? `Too early to project, resets ${resetText}` : 'Too early to project';
}

function noLocalLimitsNote(coverage: readonly UsageCoverageRow[] | null | undefined): string {
  const rows = coverage ?? [];
  const names = rows.filter((row) => row.limitSource === 'none').map((row) => vendorLabelOf(row.vendor));
  if (names.length === 0) return '';
  const joined = names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
  return `No plan limits on this machine for ${joined}: they keep no limit data locally, so only spend shows below.`;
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

interface StripFrame {
  width: number;
  height: number;
  scaleMaxPct: number;
}

interface StripLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

type StripTextAnchor = 'start' | 'middle' | 'end';

interface StripText {
  x: number;
  y: number;
  text: string;
  anchor: StripTextAnchor;
}

export interface ChartStripGeometry {
  width: number;
  height: number;
  paper: { x: number; y: number; width: number; height: number };
  holes: readonly { cx: number; cy: number }[];
  minorLines: readonly StripLine[];
  majorLines: readonly StripLine[];
  axisLabels: readonly StripText[];
  dayLabels: readonly StripText[];
  valueLabels: readonly StripText[];
  limitLine: StripLine | null;
  limitLabel: StripText | null;
  inkPath: string;
  pacePath: string | null;
  outLine: StripLine | null;
  outLabel: StripText | null;
  carriage: StripLine | null;
  penPath: string | null;
}

interface LimitStripGeometry extends ChartStripGeometry {
  penX: number | null;
  penY: number | null;
  limitY: number;
  outX: number | null;
  atResetPct: number | null;
  majorTicks: readonly { x: number; label: string }[];
}

interface PlotBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const LIMIT_SCALE_MAX_PCT = 125;
const BINDING_STRIP_FRAME: StripFrame = { width: 560, height: 132, scaleMaxPct: LIMIT_SCALE_MAX_PCT };
const OTHER_STRIP_FRAME: StripFrame = { width: 560, height: 104, scaleMaxPct: LIMIT_SCALE_MAX_PCT };
const CONTEXT_STRIP_FRAME: StripFrame = { width: 110, height: 26, scaleMaxPct: 100 };
const SPEND_STRIP_FRAME: StripFrame = { width: 860, height: 190, scaleMaxPct: 115 };
const MINOR_LINES_PER_MAJOR = 4;
const SPROCKET_SPACING_PX = 24;
const OUT_LABEL_FLIP_PX = 90;
const STRIP_CHAR_WIDTH_PX = 7.5;
const CONTEXT_PEN_SHARE = 0.92;
const CONTEXT_GRID_COLUMNS = 8;
const SPEND_TARGET_TICK_COUNT = 3;
const SPEND_AMOUNT_LABEL_MAX_DAYS = 10;
const LIMIT_GRID_PCTS = [25, 50, 75];

function roundedCoordinate(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampShare(share: number): number {
  return Math.min(Math.max(share, 0), 1);
}

function pathThrough(points: readonly (readonly [number, number])[]): string {
  return points.map(([x, y], pointIndex) => `${pointIndex === 0 ? 'M' : 'L'} ${roundedCoordinate(x)} ${roundedCoordinate(y)}`).join(' ');
}

function sprocketHoles(box: PlotBox, holeY: number): { cx: number; cy: number }[] {
  const holes: { cx: number; cy: number }[] = [];
  for (let holeX = box.left + 10; holeX < box.right; holeX += SPROCKET_SPACING_PX) holes.push({ cx: holeX, cy: holeY });
  return holes;
}

function verticalGrid(box: PlotBox, divisionCount: number): { minorLines: StripLine[]; majorLines: StripLine[] } {
  const minorLines: StripLine[] = [];
  const majorLines: StripLine[] = [];
  for (let division = 0; division <= divisionCount; division += 1) {
    const gridX = roundedCoordinate(box.left + (division / divisionCount) * (box.right - box.left));
    const line = { x1: gridX, y1: box.top, x2: gridX, y2: box.bottom };
    if (division % MINOR_LINES_PER_MAJOR === 0) {
      majorLines.push(line);
      continue;
    }
    minorLines.push(line);
  }
  return { minorLines, majorLines };
}

function penMarkPath(penX: number, penY: number, size: number): string {
  return `M ${roundedCoordinate(penX)} ${roundedCoordinate(penY)} l ${size} ${-size / 2} l 0 ${size} z`;
}

function majorTickLabel(key: LimitWindowView['key'], windowStartMs: number | null, tickIndex: number): string {
  if (key === 'fiveHour') return `${tickIndex}h`;
  if (windowStartMs === null) return '';
  return WEEKDAY_NAMES[clock.partsOf(windowStartMs + tickIndex * DAY_MS).weekday] ?? '';
}

function runOutShareOf(window: LimitWindowView, windowStartMs: number | null, lengthMs: number): number | null {
  if (window.runsOutAtMs === null || window.resetsAtMs === null || windowStartMs === null) return null;
  if (window.runsOutAtMs >= window.resetsAtMs) return null;
  return (window.runsOutAtMs - windowStartMs) / lengthMs;
}

function outLabelOf(outX: number, box: PlotBox, text: string): StripText {
  if (outX - box.left < OUT_LABEL_FLIP_PX) return { x: outX + 4, y: box.top + 10, text, anchor: 'start' };
  return { x: outX - 4, y: box.top + 10, text, anchor: 'end' };
}

function limitStripGeometry(window: LimitWindowView, frame: StripFrame, now: number): LimitStripGeometry {
  const box: PlotBox = { left: 34, right: frame.width - 14, top: 14, bottom: frame.height - 24 };
  const xOf = (share: number) => roundedCoordinate(box.left + clampShare(share) * (box.right - box.left));
  const yOf = (pct: number) => roundedCoordinate(box.bottom - (Math.min(Math.max(pct, 0), frame.scaleMaxPct) / frame.scaleMaxPct) * (box.bottom - box.top));
  const lengthMs = PACE_WINDOW_SPECS[window.key].lengthMs;
  const windowStartMs = window.resetsAtMs === null ? null : window.resetsAtMs - lengthMs;
  const majorCount = window.key === 'fiveHour' ? 5 : 7;
  const majorTicks = Array.from({ length: majorCount - 1 }, (_slot, tickIndex) => ({
    x: xOf(tickIndex / majorCount),
    label: majorTickLabel(window.key, windowStartMs, tickIndex),
  }));
  const limitY = yOf(100);
  const penX = window.elapsedPct === null ? null : xOf(window.elapsedPct / 100);
  const penY = penX === null ? null : yOf(window.usedPct);
  const runOutShare = penX === null ? null : runOutShareOf(window, windowStartMs, lengthMs);
  const outX = runOutShare === null ? null : xOf(runOutShare);
  const atResetPct = penX !== null && outX === null && window.projectedPct !== null ? window.projectedPct : null;
  const grid = verticalGrid(box, majorCount * MINOR_LINES_PER_MAJOR);
  const resetText = resetClockText(window.resetsAtMs, now);
  const runOutText = window.runsOutAtMs === null ? '' : resetClockText(window.runsOutAtMs, now);
  const paceEnd: readonly [number, number] | null = outX !== null
    ? [outX, limitY]
    : (atResetPct !== null ? [box.right, yOf(atResetPct)] : null);
  return {
    width: frame.width,
    height: frame.height,
    paper: { x: box.left, y: 4, width: box.right - box.left, height: frame.height - 12 },
    holes: sprocketHoles(box, 9),
    minorLines: [
      ...grid.minorLines,
      ...LIMIT_GRID_PCTS.map((pct) => ({ x1: box.left, y1: yOf(pct), x2: box.right, y2: yOf(pct) })),
    ],
    majorLines: grid.majorLines,
    axisLabels: [
      { x: box.left - 6, y: limitY + 3, text: '100', anchor: 'end' },
      { x: box.left - 6, y: box.bottom + 3, text: '0', anchor: 'end' },
      ...(resetText ? [{ x: box.right, y: box.bottom + 13, text: `RESET ${resetText.toUpperCase()}`, anchor: 'end' as const }] : []),
    ],
    dayLabels: majorTicks
      .filter((tick) => !resetText || tick.x + 4 + tick.label.length * STRIP_CHAR_WIDTH_PX < box.right - (resetText.length + 6) * STRIP_CHAR_WIDTH_PX - 8)
      .map((tick) => ({ x: tick.x + 4, y: box.bottom + 13, text: tick.label, anchor: 'start' as const })),
    valueLabels: atResetPct === null ? [] : [{ x: box.right - 6, y: yOf(atResetPct) - 6, text: `${Math.round(atResetPct)}% at reset`, anchor: 'end' }],
    limitLine: { x1: box.left, y1: limitY, x2: box.right, y2: limitY },
    limitLabel: { x: box.left + 4, y: limitY - 4, text: 'LIMIT', anchor: 'start' },
    inkPath: penX === null || penY === null ? '' : pathThrough([[box.left, box.bottom], [penX, penY]]),
    pacePath: penX === null || penY === null || paceEnd === null ? null : pathThrough([[penX, penY], paceEnd]),
    outLine: outX === null ? null : { x1: outX, y1: box.top, x2: outX, y2: box.bottom },
    outLabel: outX === null ? null : outLabelOf(outX, box, runOutText ? `OUT ${runOutText.toUpperCase()}` : 'OUT'),
    carriage: penX === null ? null : { x1: penX, y1: 4, x2: penX, y2: frame.height - 8 },
    penPath: penX === null || penY === null ? null : penMarkPath(penX, penY, 8),
    penX,
    penY,
    limitY,
    outX,
    atResetPct,
    majorTicks,
  };
}

function contextStripGeometry(contextPct: number, frame: StripFrame): ChartStripGeometry {
  const box: PlotBox = { left: 2, right: frame.width - 2, top: 4, bottom: frame.height - 3 };
  const xOf = (share: number) => roundedCoordinate(box.left + clampShare(share) * (box.right - box.left));
  const yOf = (pct: number) => roundedCoordinate(box.bottom - (Math.min(Math.max(pct, 0), frame.scaleMaxPct) / frame.scaleMaxPct) * (box.bottom - box.top));
  const penX = xOf(CONTEXT_PEN_SHARE);
  const limitY = yOf(100);
  return {
    width: frame.width,
    height: frame.height,
    paper: { x: 0.5, y: 0.5, width: frame.width - 1, height: frame.height - 1 },
    holes: [],
    minorLines: Array.from({ length: CONTEXT_GRID_COLUMNS - 1 }, (_slot, columnIndex) => {
      const gridX = xOf((columnIndex + 1) / CONTEXT_GRID_COLUMNS);
      return { x1: gridX, y1: box.top, x2: gridX, y2: box.bottom };
    }),
    majorLines: [],
    axisLabels: [],
    dayLabels: [],
    valueLabels: [],
    limitLine: { x1: box.left, y1: limitY, x2: box.right, y2: limitY },
    limitLabel: null,
    inkPath: pathThrough([[box.left, box.bottom], [penX, yOf(contextPct)]]),
    pacePath: null,
    outLine: null,
    outLabel: null,
    carriage: { x1: penX, y1: 1, x2: penX, y2: frame.height - 1 },
    penPath: null,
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
  const xOf = (dayPosition: number) => roundedCoordinate(box.left + (dayPosition / Math.max(dayCount, 1)) * (box.right - box.left));
  const yOf = (usd: number) => roundedCoordinate(box.bottom - (Math.min(Math.max(usd, 0), scaleMaxUsd) / scaleMaxUsd) * (box.bottom - box.top));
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
    valueLabels: totals.flatMap((totalUsd, dayIndex) => (showsEveryAmount || dayIndex === peakIndex
      ? [{ x: xOf(dayIndex + 0.5), y: yOf(totalUsd) - 8, text: formatUsd(totalUsd), anchor: 'middle' as const }]
      : [])),
    limitLine: null,
    limitLabel: null,
    inkPath: lastPoint === null ? '' : pathThrough([[box.left, yOf(totals[0] ?? 0)], ...dayPoints, [box.right, lastPoint[1]]]),
    pacePath: null,
    outLine: null,
    outLabel: null,
    carriage: lastPoint === null ? null : { x1: box.right, y1: 8, x2: box.right, y2: frame.height - 14 },
    penPath: lastPoint === null ? null : penMarkPath(box.right, lastPoint[1], 10),
  };
}

function spendTraceLabel(daily: readonly UsageDailyVendorRow[]): string {
  if (daily.length === 0) return 'Daily spend: no days in this range';
  const dayTexts = daily.map((day) => `${day.day}${day.source === 'history' ? ' (history)' : ''} ${formatUsd(dayTotalCost(day))}`);
  return `Daily spend: ${dayTexts.join(', ')}`;
}

export interface CounterCell {
  char: string;
  isDigit: boolean;
  isAccent: boolean;
  rollToChar: string | null;
}

export function counterCells(text: string, accentFromIndex: number | null, rollsLastDigit = false): CounterCell[] {
  const characters = [...text];
  const lastIndex = characters.length - 1;
  return characters.map((char, charIndex) => {
    const isDigit = /^[0-9]$/.test(char);
    const isRolling = rollsLastDigit && isDigit && charIndex === lastIndex;
    return {
      char,
      isDigit,
      isAccent: isDigit && accentFromIndex !== null && charIndex >= accentFromIndex,
      rollToChar: isRolling ? String((Number(char) + 1) % 10) : null,
    };
  });
}

function moneyCounterText(usd: number): string {
  const shownUsd = Number.isFinite(usd) && usd > 0 ? usd : 0;
  return `$${shownUsd.toFixed(2).padStart(7, '0')}`;
}

function usedCounterText(usedPct: number): string {
  return `${String(Math.min(999, Math.max(0, Math.round(usedPct)))).padStart(3, '0')}%`;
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

export function tapeLines(rows: readonly UsageBreakdownRow[], totalUsd: number, tab: BreakdownTab = 'agent'): TapeLine[] {
  const nameOf = BREAKDOWN_NAMERS[tab];
  return rows.map((row) => {
    const cacheText = row.cacheHitPct === null ? NO_VALUE : formatPercent(row.cacheHitPct);
    return {
      key: row.key,
      name: nameOf(row.label),
      cost: tapeAmountText(row.costUSD),
      share: (totalUsd > 0 ? formatPercent((row.costUSD / totalUsd) * 100) : NO_VALUE).padStart(TAPE_SHARE_COLUMNS, FIGURE_SPACE),
      detail: `in ${formatTokens(row.input)}  out ${formatTokens(row.output)}  cache ${cacheText}  ${formatCount(row.sessions)} sess`,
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

export function runningRows(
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
      model,
      isModelKnown: model !== NO_VALUE,
      contextText: contextPct === null ? NO_VALUE : formatPercent(contextPct),
      contextStrip: contextPct === null ? null : contextStripGeometry(contextPct, CONTEXT_STRIP_FRAME),
      lastHourText: formatUsd(row.lastHourCostUSD ?? 0),
      sessionCostText: formatUsd(row.officialCostUSD ?? row.costUSD),
      cacheHitText: row.cacheHitPct === null || row.cacheHitPct === undefined ? NO_VALUE : formatPercent(row.cacheHitPct),
    };
  });
}

interface LimitWindowModel {
  key: string;
  label: string;
  usedText: string;
  counterCells: CounterCell[];
  isOverPace: boolean;
  strip: LimitStripGeometry;
  lineText: string;
}

export interface LimitCardModel {
  key: string;
  vendorLabel: string;
  accountId: string | null;
  tone: PaceTone;
  reportedAtMs: number | null;
  isStale: boolean;
  windows: LimitWindowModel[];
}

function limitWindowModel(window: LimitWindowView, frame: StripFrame, now: number): LimitWindowModel {
  return {
    key: window.key,
    label: window.shortLabel,
    usedText: formatPercent(window.usedPct),
    counterCells: counterCells(usedCounterText(window.usedPct), null),
    isOverPace: window.tone !== 'ok',
    strip: limitStripGeometry(window, frame, now),
    lineText: projectionLineText(window, now),
  };
}

function limitCardModel(card: LimitCardView, now: number): LimitCardModel {
  const windows = [limitWindowModel(card.binding, BINDING_STRIP_FRAME, now)];
  if (card.other) windows.push(limitWindowModel(card.other, OTHER_STRIP_FRAME, now));
  return {
    key: card.key,
    vendorLabel: card.vendorLabel,
    accountId: card.accountId,
    tone: card.tone,
    reportedAtMs: card.reportedAtMs,
    isStale: card.isStale,
    windows,
  };
}

export function agoTextAt(stampMs: number | null | undefined, now: number): string {
  if (typeof stampMs !== 'number' || !Number.isFinite(stampMs) || stampMs <= 0) return 'never';
  return `${elapsedText(now - stampMs, { rounding: 'round', wording: 'compact', suffix: '', justNowBelowSeconds: 0 })} ago`;
}

export function scanAgeText(scanTs: number | null, now: number): string {
  if (scanTs === null || scanTs <= 0) return '';
  return `Scanned ${agoTextAt(scanTs, now)}`;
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
    totalCells: counterCells(totalCounterText, totalCounterText.indexOf('.') + 1, true),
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
    unavailableText: report && isUsageUnavailable(report) ? usageErrorLine(report) : null,
    warning: report?.warning ?? null,
    scanTs: typeof report?.ts === 'number' && report.ts > 0 ? report.ts : null,
    limitCards: limitCards(input.planLimitsByVendor, input.accountPlanLimits, now).map((card) => limitCardModel(card, now)),
    missingLimitsNote: noLocalLimitsNote(report?.coverage),
    runningRows: runningRows(input.sessions, input.meterOf),
    spend: report && ranges ? spendView(report, ranges[input.rangeKey], input.rangeKey, input.breakdownTab) : null,
    coverage: report?.coverage ? coverageRows(report) : null,
    isScanning: report === null,
  };
}

export const NO_LIMITS_TEXT = 'No agent has reported plan limits yet. Limits appear automatically after a Claude Code, Codex or Kimi Code turn.';

export { NO_VALUE, formatCount, formatTokens, formatUsd };
