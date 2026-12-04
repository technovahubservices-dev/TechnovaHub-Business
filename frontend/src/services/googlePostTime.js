const INDIA_TIMEZONES = new Set(['Asia/Kolkata', 'Asia/Calcutta']);
const UTC_TIMEZONES = new Set(['UTC', 'Etc/UTC', 'Etc/GMT', 'GMT']);

export function timePartsFrom24Hour(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value ?? ''));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return {
    hour: String(hour % 12 || 12).padStart(2, '0'),
    minute: match[2],
    period: hour < 12 ? 'AM' : 'PM',
  };
}

export function timeTo24Hour({ hour, minute, period }) {
  const hourNumber = Number(hour);
  const minuteNumber = Number(minute);
  const meridiem = String(period ?? '').toUpperCase();
  if (!Number.isInteger(hourNumber) || hourNumber < 1 || hourNumber > 12
    || !Number.isInteger(minuteNumber) || minuteNumber < 0 || minuteNumber > 59
    || !['AM', 'PM'].includes(meridiem)) return null;
  const normalizedHour = (hourNumber % 12) + (meridiem === 'PM' ? 12 : 0);
  return `${String(normalizedHour).padStart(2, '0')}:${String(minuteNumber).padStart(2, '0')}`;
}

export function format12HourTime(value) {
  const parts = timePartsFrom24Hour(value);
  return parts ? `${parts.hour}:${parts.minute} ${parts.period}` : '—';
}

export function formatConfiguredTime(value, timezone = 'UTC', referenceDate = new Date()) {
  const time = format12HourTime(value);
  if (time === '—') return time;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'short' })
      .formatToParts(referenceDate).map(({ type, value: partValue }) => [type, partValue]));
    return `${time} ${zoneLabel(timezone, parts)} (${timezone})`;
  } catch {
    return `${time} UTC (UTC; invalid timezone)`;
  }
}

function zonedParts(date, timezone) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h12',
    timeZoneName: 'short',
  }).formatToParts(date).map(({ type, value }) => [type, value]));
}

function zoneLabel(timezone, parts) {
  return INDIA_TIMEZONES.has(timezone) ? 'IST' : UTC_TIMEZONES.has(timezone) ? 'UTC' : parts.timeZoneName;
}

export function formatZonedTime(value, timezone = 'UTC') {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  try {
    const parts = zonedParts(date, timezone);
    const hour = String(Number(parts.hour)).padStart(2, '0');
    return `${hour}:${parts.minute} ${parts.dayPeriod} ${zoneLabel(timezone, parts)} (${timezone})`;
  } catch {
    return `${format12HourTime(`${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`)} UTC (UTC; invalid timezone)`;
  }
}

export function formatZonedDateTime(value, timezone = 'UTC') {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  try {
    const parts = zonedParts(date, timezone);
    const hour = String(Number(parts.hour)).padStart(2, '0');
    return `${parts.month} ${parts.day}, ${parts.year}, ${hour}:${parts.minute} ${parts.dayPeriod} ${zoneLabel(timezone, parts)} (${timezone})`;
  } catch {
    return `${formatZonedTime(value, 'UTC')} (invalid timezone)`;
  }
}
