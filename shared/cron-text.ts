const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const SINGLE_NUMBER = /^\d{1,2}$/;

function minuteStepText(minute: string): string | null {
  if (minute === '*' || minute === '*/1') return 'every minute';
  const step = /^\*\/(\d{1,2})$/.exec(minute)?.[1];
  return step !== undefined && 60 % Number(step) === 0 ? `every ${Number(step)} minutes` : null;
}

function hourlyText(minute: string, hour: string): string | null {
  const pastHour = Number(minute) === 0 ? 'on the hour' : `at ${Number(minute)} past`;
  if (hour === '*' || hour === '*/1') return `every hour, ${pastHour}`;
  const step = /^\*\/(\d{1,2})$/.exec(hour)?.[1];
  return step !== undefined && 24 % Number(step) === 0 ? `every ${Number(step)} hours, ${pastHour}` : null;
}

function weekdaysText(dayOfWeek: string): string | null {
  if (dayOfWeek === '1-5') return 'weekdays';
  if (!/^[0-7](,[0-7])*$/.test(dayOfWeek)) return null;
  const names = [...new Set(dayOfWeek.split(',').map((day) => `${WEEKDAY_NAMES[Number(day)]}s`))];
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function daysText(dayOfMonth: string, month: string, dayOfWeek: string): string | null {
  if (month !== '*') return null;
  if (dayOfMonth === '*' && dayOfWeek === '*') return 'every day';
  if (dayOfMonth === '*') return weekdaysText(dayOfWeek);
  return dayOfWeek === '*' && SINGLE_NUMBER.test(dayOfMonth) ? `day ${Number(dayOfMonth)} of every month` : null;
}

function plainScheduleText(cron: string): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  const days = daysText(dayOfMonth, month, dayOfWeek);
  if (days === null) return null;
  if (SINGLE_NUMBER.test(minute) && SINGLE_NUMBER.test(hour)) return `${days} at ${Number(hour)}:${minute.padStart(2, '0')}`;
  if (days !== 'every day') return null;
  if (SINGLE_NUMBER.test(minute)) return hourlyText(minute, hour);
  return hour === '*' ? minuteStepText(minute) : null;
}

export function scheduleText(cron: string): string {
  return plainScheduleText(cron) ?? `on the cron schedule ${cron}`;
}
