import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import { clock, setOperatorTimezoneSource, shiftDayKey } from '../../shared/clock.ts';

const STEP_MS = 7 * 60 * 1000;
const ZONE_YEARS = [
  { zone: 'America/New_York', year: 2026 },
  { zone: 'Europe/London', year: 2026 },
  { zone: 'Australia/Lord_Howe', year: 2026 },
  { zone: 'Asia/Kathmandu', year: 2026 },
  { zone: 'Pacific/Chatham', year: 2026 },
  { zone: 'Africa/Monrovia', year: 1971 },
];

function shuffledTimestampsOf(year: number): number[] {
  const timestamps: number[] = [];
  for (let ms = Date.UTC(year, 0, 1); ms < Date.UTC(year + 1, 0, 1); ms += STEP_MS) timestamps.push(ms, ms + STEP_MS - 1);
  let seed = 1;
  for (let index = timestamps.length - 1; index > 0; index--) {
    seed = (seed * 48271) % 2147483647;
    const swapIndex = seed % (index + 1);
    [timestamps[index], timestamps[swapIndex]] = [timestamps[swapIndex] as number, timestamps[index] as number];
  }
  return timestamps;
}

test('cached dayKeyOf matches a fresh Intl formatter across DST, quarter-hour and off-grid offsets in any order', () => {
  for (const { zone, year } of ZONE_YEARS) {
    const timestamps = shuffledTimestampsOf(year);
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    for (const ms of timestamps) assert.equal(clock.dayKeyOf(ms, zone), formatter.format(ms), `${zone} at ${new Date(ms).toISOString()}`);
  }
});

test('a day starts at its first instant even when a clock change skips its midnight', (t) => {
  t.after(() => setOperatorTimezoneSource(() => null));
  for (const { zone, day } of [{ zone: 'America/Havana', day: '2026-03-08' }, { zone: 'America/Santiago', day: '2026-09-06' }]) {
    setOperatorTimezoneSource(() => zone);
    const startMs = clock.startOfDay(Date.parse(`${day}T18:00:00Z`), 0);
    assert.deepEqual([clock.dayKeyOf(startMs - 1), clock.dayKeyOf(startMs)], [shiftDayKey(day, -1), day], zone);
  }
});
