import type { YourDay } from '#shared/contracts/your-day.ts';
import { clock } from '#shared/clock.ts';
import { twoUnitDurationText } from '#shared/display-text.ts';
import { isTipNoticeShown, showYourDayNotice } from './boot/banners.ts';
import { getString, localStorageBackend, setString } from './local-store.ts';
import { claimKey, claimNotification, isNotificationClaimed } from './notify-dedupe-core.ts';
import { attentionTally } from './session-card/card-registry.ts';
import { subscribeUsage, usageSnapshot } from './usage/usage-store.ts';
import { yourDayRecapLabel, yourDaySessionWord } from '#shared/your-day-text.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const LIVE_TIP_GAP_MS = 3 * HOUR_MS;
const MORNING_START_HOUR = 4;

let openUsageView: () => void = () => {};
let nextCheckTimer: ReturnType<typeof setTimeout> | null = null;

function minutesText(ms: number) {
  return twoUnitDurationText(Math.round(ms / MINUTE_MS) * 60, { smallestUnit: 'm', dropsZeroRemainder: true });
}

function claim(category: string, now: number, ttlMs: number) {
  try {
    return claimNotification(localStorageBackend, claimKey('your-day', category), now, ttlMs);
  } catch {
    return true;
  }
}

function isClaimed(category: string, now: number, ttlMs: number) {
  return isNotificationClaimed(localStorageBackend, claimKey('your-day', category), now, ttlMs);
}

function tryDailyTip(yourDay: YourDay, now: number) {
  const topInsight = yourDay.insights[0];
  const hour = clock.hourOf(now);
  if (!topInsight || hour < MORNING_START_HOUR) return false;
  if (isClaimed(`morning-${clock.dayKeyOf(now)}`, now, DAY_MS)) return false;
  const { sessionCount, activeMs, longestStretchMs } = yourDay.yesterday;
  showYourDayNotice({
    text: topInsight.title,
    meta: `${yourDayRecapLabel(yourDay, now)}: ${sessionCount} ${yourDaySessionWord(sessionCount)}, ${minutesText(activeMs)} active, ${minutesText(longestStretchMs)} longest run`,
    actionLabel: 'Open usage',
    onAction: openUsageView,
    onDismiss: () => {},
    claimOnSight: () => claim(`morning-${clock.dayKeyOf(now)}`, clock.nowMs(), DAY_MS),
  });
  return true;
}

function ongoingStretchStartOf(yourDay: YourDay, now: number): number | null {
  if (yourDay.currentStretchEndsAt === null || now >= yourDay.currentStretchEndsAt) return null;
  return yourDay.currentStretchStartedAt;
}

function tryLiveTip(yourDay: YourDay, now: number) {
  const stretchStartedAt = ongoingStretchStartOf(yourDay, now);
  if (stretchStartedAt === null) return;
  const waitingCount = attentionTally.counts.waitingCount;
  const stretchMs = now - stretchStartedAt;
  if (waitingCount <= yourDay.usual.peakWaiting || stretchMs <= yourDay.usual.stretchMs) return;
  const silencedKey = claimKey('your-day', `live-silenced-${clock.dayKeyOf(now)}`);
  if (getString(silencedKey)) return;
  if (isClaimed('live', now, LIVE_TIP_GAP_MS)) return;
  showYourDayNotice({
    text: `${minutesText(stretchMs)} without a break, ${waitingCount} sessions waiting. 15 minutes off costs your agents nothing.`,
    meta: `Usual: ${minutesText(yourDay.usual.stretchMs)} run, ${Math.round(yourDay.usual.peakWaiting)} waiting`,
    actionLabel: 'Open usage',
    onAction: openUsageView,
    onDismiss: () => setString(silencedKey, String(now)),
    claimOnSight: () => claim('live', clock.nowMs(), LIVE_TIP_GAP_MS),
  });
}

function nextMorningStartAt(now: number) {
  const morningToday = clock.startOfDay(now) + MORNING_START_HOUR * HOUR_MS;
  return now < morningToday ? morningToday : clock.startOfDay(now, -1) + MORNING_START_HOUR * HOUR_MS;
}

function nextTipDeadlineOf(yourDay: YourDay, now: number) {
  const stretchStartedAt = ongoingStretchStartOf(yourDay, now);
  const stretchDeadlines = stretchStartedAt === null || yourDay.currentStretchEndsAt === null ? [] : [stretchStartedAt + yourDay.usual.stretchMs + 1, yourDay.currentStretchEndsAt];
  return Math.min(nextMorningStartAt(now), ...stretchDeadlines.filter((deadline) => deadline > now));
}

function scheduleNextTipCheck(yourDay: YourDay | null, now: number) {
  if (nextCheckTimer !== null) clearTimeout(nextCheckTimer);
  nextCheckTimer = null;
  if (!yourDay) return;
  nextCheckTimer = setTimeout(checkYourDayTips, nextTipDeadlineOf(yourDay, now) - now);
}

function checkYourDayTips() {
  const now = clock.nowMs();
  const yourDay = usageSnapshot().sessions?.yourDay ?? null;
  scheduleNextTipCheck(yourDay, now);
  if (document.visibilityState !== 'visible' || !yourDay || isTipNoticeShown()) return;
  if (tryDailyTip(yourDay, now)) return;
  tryLiveTip(yourDay, now);
}

export function startYourDayTips({ openUsage }: { openUsage: () => void }) {
  openUsageView = openUsage;
  subscribeUsage((change) => {
    if (change === 'sessions') checkYourDayTips();
  });
  document.addEventListener('visibilitychange', checkYourDayTips);
  checkYourDayTips();
}
