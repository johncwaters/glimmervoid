import { clock } from '#shared/clock.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const LATEST_VALID_MS = 8.64e15;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function resetClockText(resetsAtMs: number | null, now: number): string {
  if (resetsAtMs === null || !Number.isFinite(resetsAtMs) || resetsAtMs <= 0 || resetsAtMs > LATEST_VALID_MS) return '';
  const hourMinuteText = clock.format(resetsAtMs, 'hour-minute');
  if (clock.dayKeyOf(resetsAtMs) === clock.dayKeyOf(now)) return hourMinuteText;
  const resetParts = clock.partsOf(resetsAtMs);
  if (resetsAtMs - now < 7 * DAY_MS && resetParts.weekday !== clock.partsOf(now).weekday) {
    return `${WEEKDAY_NAMES[resetParts.weekday]} ${hourMinuteText}`;
  }
  return `${MONTH_NAMES[resetParts.month - 1]} ${resetParts.day} ${hourMinuteText}`;
}
