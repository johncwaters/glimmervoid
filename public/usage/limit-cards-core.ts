import { clock } from '#shared/clock.ts';
import { numberOr, textOr } from '#shared/coerce.ts';
import { DEFAULT_LOCAL_ACCOUNT_LABEL } from '#shared/contracts/agent-accounts.ts';
import type { AgentAccountStatus } from '#shared/contracts/agent-accounts.ts';
import { LOGIN_STATE_TEXT } from '../settings/settings-accounts-core.ts';
import { WEEKDAY_NAMES, resetClockText } from '../usage-limit-text-core.ts';
import { counterCells, usedCounterText } from './counter-core.ts';
import type { CounterCell } from './counter-core.ts';
import { MINOR_LINES_PER_MAJOR, pathThrough, penMarkPath, plotScales, sprocketHoles, verticalGrid } from './strip-geometry-core.ts';
import type { ChartStripGeometry, PlotBox, StripFrame, StripLine, StripText } from './strip-geometry-core.ts';
import { NO_VALUE, formatPercent, planLimitsBucketsOf, planLimitsVendorOf, planWindowHistoryOf, planWindowOf } from './usage-store-core.ts';
import type { PlanLimits, PlanLimitsVendor } from './usage-store-core.ts';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const UNKNOWN_ACCOUNT_LABEL = 'Unknown account';
const WEEK_MS = 7 * DAY_MS;
const HOURS_PER_SHORT_WINDOW = 5;
const DAY_LABEL_MIN_MS = 12 * HOUR_MS;
const PLAN_LIMIT_STALE_MS = HOUR_MS;
const PROJECTION_MIN_ELAPSED_PCT = 10;
const PACE_WARN_PCT = 80;
const PACE_FAIL_PCT = 100;

const VENDOR_LABELS: Readonly<Record<string, string>> = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  pi: 'pi',
});

const AGENT_ID_BY_VENDOR: Readonly<Record<string, string>> = Object.freeze({
  claude: 'claude-code',
  codex: 'codex',
  antigravity: 'antigravity',
  pi: 'pi',
});

const MODEL_MARK_IDS: ReadonlySet<string> = new Set(['gemini']);

const LIMIT_VENDOR_ORDER = ['claude', 'codex', 'antigravity'] as const;

const PACE_WINDOW_SPECS: Readonly<Record<'fiveHour' | 'sevenDay', { lengthMs: number; label: string }>> = Object.freeze({
  fiveHour: { lengthMs: HOURS_PER_SHORT_WINDOW * HOUR_MS, label: '5 hour' },
  sevenDay: { lengthMs: WEEK_MS, label: 'Weekly' },
});

type PaceTone = 'ok' | 'warn' | 'fail';

interface LimitWindowView {
  key: 'fiveHour' | 'sevenDay';
  usedPct: number;
  elapsedPct: number | null;
  projectedPct: number | null;
  runsOutAtMs: number | null;
  resetsAtMs: number | null;
  history: readonly (readonly [number, number])[];
  tone: PaceTone;
}

export function vendorLabelOf(vendor: string): string {
  return VENDOR_LABELS[vendor] ?? vendor;
}

export function agentIdOf(vendor: string): string | null {
  return AGENT_ID_BY_VENDOR[vendor] ?? null;
}

function markIdOf(vendor: string, bucketLabel: string | null): string | null {
  const modelId = bucketLabel?.toLowerCase() ?? '';
  if (MODEL_MARK_IDS.has(modelId)) return modelId;
  return agentIdOf(vendor);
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
    usedPct: window.pct,
    elapsedPct,
    projectedPct,
    runsOutAtMs,
    resetsAtMs: window.resetsAtMs,
    history: planWindowHistoryOf(planLimits, key),
    tone: paceToneOf(window.pct, projectedPct),
  };
}

function windowPressure(window: LimitWindowView): number {
  return Math.max(window.usedPct, window.projectedPct ?? 0);
}

export interface AccountLookup {
  statuses: () => readonly AgentAccountStatus[];
  colourOf: (accountId: string | null) => string;
}

interface OrderedLimitCard {
  vendorRank: number;
  accountId: string | null;
  accountLabel: string;
  card: LimitCardModel;
}

function limitSlotModel(key: LimitWindowView['key'], reading: PlanLimits, now: number): { slot: LimitSlotModel; window: LimitWindowView | null } {
  const window = buildLimitWindow(key, reading, now);
  const label = PACE_WINDOW_SPECS[key].label;
  if (!window) {
    return {
      window: null,
      slot: { key, label, resetText: '', usedText: NO_VALUE, counterCells: counterCells('---%', null), isOverPace: false, strip: null, emptyText: 'Reset since last report', lineText: '' },
    };
  }
  const resetText = resetClockText(window.resetsAtMs, now);
  return {
    window,
    slot: {
      key,
      label,
      resetText: resetText ? `resets ${resetText}` : '',
      usedText: formatPercent(window.usedPct),
      counterCells: counterCells(usedCounterText(window.usedPct), null),
      isOverPace: window.tone !== 'ok',
      strip: limitStripGeometry(window, LIMIT_STRIP_FRAME, now),
      emptyText: '',
      lineText: projectionLineText(window, now),
    },
  };
}

function reportedSlotsOf(reading: PlanLimits, now: number): { slot: LimitSlotModel; window: LimitWindowView | null }[] {
  const reportedKeys = (['fiveHour', 'sevenDay'] as const).filter((key) => typeof planWindowOf(reading, key)?.pct === 'number');
  const slots = reportedKeys.map((key) => limitSlotModel(key, reading, now));
  const openSlots = slots.filter(({ window }) => window !== null);
  return openSlots.length > 0 ? openSlots : slots;
}

function accountLabelOf(vendor: string, accountId: string | null, accounts: AccountLookup): string {
  const status = accounts.statuses().find((candidate) => candidate.agent === agentIdOf(vendor) && candidate.accountId === accountId);
  return status?.label ?? accountId ?? DEFAULT_LOCAL_ACCOUNT_LABEL;
}

function noReadingTextOf({ login }: AgentAccountStatus): string {
  if (login.state === 'signed-in' || login.state === 'unchecked') return 'No reading yet';
  return LOGIN_STATE_TEXT[login.state];
}

function cardsWithoutReading(vendor: PlanLimitsVendor, shownCards: readonly OrderedLimitCard[], accounts: AccountLookup): OrderedLimitCard[] {
  return accounts.statuses()
    .filter((status) => status.agent === agentIdOf(vendor) && !status.isPending && !shownCards.some(({ accountId }) => accountId === status.accountId))
    .map((status) => ({
      vendorRank: LIMIT_VENDOR_ORDER.indexOf(vendor),
      accountId: status.accountId,
      accountLabel: status.label,
      card: {
        key: `${vendor}:${status.accountId ?? 'default'}`,
        vendorLabel: vendorLabelOf(vendor),
        markId: agentIdOf(vendor),
        accountLabel: status.label,
        accountColour: accounts.colourOf(status.accountId),
        tone: 'ok',
        reportedAtMs: null,
        isStale: false,
        noReadingText: noReadingTextOf(status),
        slots: [],
      },
    }));
}

function cardsFromVendorReading(vendor: PlanLimitsVendor, reading: PlanLimits | null, now: number, accounts: AccountLookup): OrderedLimitCard[] {
  const cards = reading ? buildLimitCardsFromReading(reading, now, accounts) : [];
  const accountCount = accounts.statuses().filter((status) => status.agent === agentIdOf(vendor) && !status.isPending).length;
  if (accountCount <= 1) return [...cards, ...cardsWithoutReading(vendor, cards, accounts)];
  const unattributedCards = cards.map((ordered) => ({
    ...ordered,
    accountLabel: UNKNOWN_ACCOUNT_LABEL,
    card: { ...ordered.card, key: `unknown:${ordered.card.key}`, accountLabel: UNKNOWN_ACCOUNT_LABEL, accountColour: 'var(--text-muted)' },
  }));
  return [...unattributedCards, ...cardsWithoutReading(vendor, [], accounts)];
}

function buildLimitCardFromReading(
  reading: PlanLimits,
  now: number,
  accounts: AccountLookup,
  bucket?: { id: string; label: string; isSoleDefault: boolean },
): OrderedLimitCard | null {
  const vendor = planLimitsVendorOf(reading);
  const reportedSlots = reportedSlotsOf(reading, now);
  if (reportedSlots.length === 0) return null;
  const liveWindows = reportedSlots.map(({ window }) => window).filter((window): window is LimitWindowView => window !== null);
  const binding = liveWindows.sort((left, right) => windowPressure(right) - windowPressure(left))[0] ?? null;
  const reportedAtMs = numberOr(reading.ts, null);
  const isStale = reportedAtMs !== null && now - reportedAtMs >= PLAN_LIMIT_STALE_MS;
  const accountId = textOr(reading.accountId, null);
  const accountLabel = accountLabelOf(vendor, accountId, accounts);
  const baseVendorLabel = vendorLabelOf(vendor);
  const showBucketKey = bucket !== undefined && !bucket.isSoleDefault;
  const key = showBucketKey ? `${vendor}:${accountId ?? 'default'}:${bucket.id}` : `${vendor}:${accountId ?? 'default'}`;
  const showBucketLabel = showBucketKey && bucket.label.toLowerCase() !== baseVendorLabel.toLowerCase();
  const vendorRank = LIMIT_VENDOR_ORDER.indexOf(vendor);
  return {
    vendorRank: vendorRank === -1 ? LIMIT_VENDOR_ORDER.length : vendorRank,
    accountId,
    accountLabel,
    card: {
      key,
      vendorLabel: showBucketLabel ? `${baseVendorLabel} / ${bucket.label}` : baseVendorLabel,
      markId: markIdOf(vendor, showBucketLabel ? bucket.label : null),
      accountLabel,
      accountColour: accounts.colourOf(accountId),
      tone: binding?.tone ?? 'ok',
      reportedAtMs,
      isStale,
      noReadingText: '',
      slots: reportedSlots.map(({ slot }) => slot),
    },
  };
}

function buildLimitCardsFromReading(reading: PlanLimits, now: number, accounts: AccountLookup): OrderedLimitCard[] {
  const buckets = planLimitsBucketsOf(reading);
  if (buckets.length === 0) {
    const singleCard = buildLimitCardFromReading(reading, now, accounts);
    return singleCard ? [singleCard] : [];
  }
  const vendor = planLimitsVendorOf(reading);
  const cards: OrderedLimitCard[] = [];
  for (const bucket of buckets) {
    const isSoleDefault = buckets.length === 1 && bucket.id === vendor;
    const card = buildLimitCardFromReading(
      { ...reading, fiveHour: bucket.fiveHour ?? null, sevenDay: bucket.sevenDay ?? null },
      now,
      accounts,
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
  accounts: AccountLookup,
): LimitCardModel[] {
  const accountsByVendor = new Map<PlanLimitsVendor, PlanLimits[]>();
  for (const reading of accountPlanLimits) {
    const vendor = planLimitsVendorOf(reading);
    const list = accountsByVendor.get(vendor) ?? [];
    list.push(reading);
    accountsByVendor.set(vendor, list);
  }
  const cards: OrderedLimitCard[] = [];
  for (const vendor of LIMIT_VENDOR_ORDER) {
    const accountCards = (accountsByVendor.get(vendor) ?? [])
      .flatMap((reading) => buildLimitCardsFromReading(reading, now, accounts));
    if (accountCards.length === 0) {
      cards.push(...cardsFromVendorReading(vendor, planLimitsByVendor[vendor], now, accounts));
      continue;
    }
    cards.push(...accountCards, ...cardsWithoutReading(vendor, accountCards, accounts));
  }
  return cards
    .sort((left, right) => left.vendorRank - right.vendorRank || Number(left.accountId !== null) - Number(right.accountId !== null) || left.accountLabel.localeCompare(right.accountLabel))
    .map((ordered) => ordered.card);
}

function projectionWaitText(key: LimitWindowView['key']): string {
  const waitMinutes = Math.round((PACE_WINDOW_SPECS[key].lengthMs * PROJECTION_MIN_ELAPSED_PCT) / 100 / 60000);
  if (waitMinutes < 120) return `${waitMinutes} min`;
  return `${Math.round(waitMinutes / 60)} h`;
}

function projectionLineText(window: LimitWindowView, now: number): string {
  if (window.usedPct >= PACE_FAIL_PCT) return 'Limit reached';
  if (window.runsOutAtMs !== null) {
    const runOutClock = resetClockText(window.runsOutAtMs, now);
    return runOutClock ? `Runs out about ${runOutClock}` : 'Runs out before reset';
  }
  if (window.projectedPct !== null) return `On pace for ${Math.round(window.projectedPct)}% by reset`;
  if (window.resetsAtMs === null) return 'No reset time reported';
  return `Projects after the first ${projectionWaitText(window.key)}`;
}

interface LimitSlotModel {
  key: LimitWindowView['key'];
  label: string;
  resetText: string;
  usedText: string;
  counterCells: CounterCell[];
  isOverPace: boolean;
  strip: ChartStripGeometry | null;
  emptyText: string;
  lineText: string;
}

export interface LimitCardModel {
  key: string;
  vendorLabel: string;
  markId: string | null;
  accountLabel: string;
  accountColour: string;
  tone: PaceTone;
  reportedAtMs: number | null;
  isStale: boolean;
  noReadingText: string;
  slots: LimitSlotModel[];
}

const LIMIT_SCALE_MAX_PCT = 125;
const LIMIT_STRIP_FRAME: StripFrame = { width: 420, height: 104, scaleMaxPct: LIMIT_SCALE_MAX_PCT };
const OUT_LABEL_FLIP_PX = 90;
const LIMIT_GRID_PCTS = [25, 50, 75];

type WindowGrid = ReturnType<typeof verticalGrid> & { tickLabels: StripText[] };

function hourGrid(box: PlotBox): WindowGrid {
  const hourPx = (box.right - box.left) / HOURS_PER_SHORT_WINDOW;
  return {
    ...verticalGrid(box, HOURS_PER_SHORT_WINDOW * MINOR_LINES_PER_MAJOR),
    tickLabels: Array.from({ length: HOURS_PER_SHORT_WINDOW }, (_slot, hour) => ({ x: box.left + hour * hourPx + 4, y: box.bottom + 13, text: `${hour}h`, anchor: 'start' as const })),
  };
}

function dayGrid(box: PlotBox, xOf: (share: number) => number, windowStartMs: number): WindowGrid {
  const windowEndMs = windowStartMs + WEEK_MS;
  const midnights = Array.from({ length: 9 }, (_slot, dayIndex) => clock.startOfDay(windowStartMs, -dayIndex));
  const lineAt = (atMs: number): StripLine => {
    const lineX = xOf((atMs - windowStartMs) / WEEK_MS);
    return { x1: lineX, y1: box.top, x2: lineX, y2: box.bottom };
  };
  const isInside = (atMs: number) => atMs > windowStartMs && atMs < windowEndMs;
  const labelledDays = midnights.slice(0, -1).map((midnightMs, dayIndex) => ({ startMs: Math.max(midnightMs, windowStartMs), endMs: Math.min(midnights[dayIndex + 1], windowEndMs), midnightMs }))
    .filter(({ startMs, endMs }) => endMs - startMs >= DAY_LABEL_MIN_MS);
  return {
    minorLines: midnights.flatMap((midnightMs) => [6, 12, 18].map((hour) => midnightMs + hour * HOUR_MS)).filter(isInside).map(lineAt),
    majorLines: [windowStartMs, ...midnights.filter(isInside), windowEndMs].map(lineAt),
    tickLabels: labelledDays.map(({ startMs, midnightMs }) => ({ x: lineAt(startMs).x1 + 4, y: box.bottom + 13, text: WEEKDAY_NAMES[clock.partsOf(midnightMs + 12 * HOUR_MS).weekday] ?? '', anchor: 'start' as const })),
  };
}

function windowGridOf(key: LimitWindowView['key'], box: PlotBox, xOf: (share: number) => number, windowStartMs: number | null): WindowGrid {
  if (key === 'fiveHour') return hourGrid(box);
  if (windowStartMs === null) return { minorLines: [], majorLines: [], tickLabels: [] };
  return dayGrid(box, xOf, windowStartMs);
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

function usedSoFarPath(window: LimitWindowView, { xOf, yOf }: ReturnType<typeof plotScales>, windowStartMs: number, now: number): string {
  const { lengthMs } = PACE_WINDOW_SPECS[window.key];
  const recordedPoints = window.history.filter(([atMs]) => atMs > windowStartMs && atMs < now);
  const points: (readonly [number, number])[] = [[windowStartMs, 0], ...recordedPoints, [now, window.usedPct]];
  return pathThrough(points.map(([atMs, pct]) => [xOf((atMs - windowStartMs) / lengthMs), yOf(pct)]));
}

function limitStripGeometry(window: LimitWindowView, frame: StripFrame, now: number): ChartStripGeometry {
  const box: PlotBox = { left: 34, right: frame.width - 14, top: 14, bottom: frame.height - 24 };
  const scales = plotScales(box, frame.scaleMaxPct);
  const { xOf, yOf } = scales;
  const lengthMs = PACE_WINDOW_SPECS[window.key].lengthMs;
  const windowStartMs = window.resetsAtMs === null ? null : window.resetsAtMs - lengthMs;
  const limitY = yOf(100);
  const penX = window.elapsedPct === null ? null : xOf(window.elapsedPct / 100);
  const penY = penX === null ? null : yOf(window.usedPct);
  const runOutShare = penX === null ? null : runOutShareOf(window, windowStartMs, lengthMs);
  const outX = runOutShare === null ? null : xOf(runOutShare);
  const atResetPct = penX !== null && outX === null && window.projectedPct !== null ? window.projectedPct : null;
  const grid = windowGridOf(window.key, box, xOf, windowStartMs);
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
    ],
    dayLabels: grid.tickLabels,
    limitLine: { x1: box.left, y1: limitY, x2: box.right, y2: limitY },
    inkPath: windowStartMs === null ? '' : usedSoFarPath(window, scales, windowStartMs, now),
    pacePath: penX === null || penY === null || paceEnd === null ? undefined : pathThrough([[penX, penY], paceEnd]),
    outLine: outX === null ? undefined : { x1: outX, y1: box.top, x2: outX, y2: box.bottom },
    outLabel: outX === null ? undefined : outLabelOf(outX, box, runOutText ? `OUT ${runOutText.toUpperCase()}` : 'OUT'),
    carriage: penX === null ? undefined : { x1: penX, y1: 4, x2: penX, y2: box.bottom },
    penPath: penX === null || penY === null ? undefined : penMarkPath(penX, penY, 8),
  };
}
